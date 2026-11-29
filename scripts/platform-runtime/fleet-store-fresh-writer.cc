#include <linux/magic.h>
#include <linux/openat2.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

extern "C" void fixture_readback(const char*) __attribute__((weak));

namespace {

struct Refusal { const char* reason; };

void require(bool condition, const char* reason) {
  if (!condition) throw Refusal{reason};
}

class Descriptor {
 public:
  explicit Descriptor(int fd) : value(fd) { require(value >= 0, "open"); }
  Descriptor(const Descriptor&) = delete;
  Descriptor& operator=(const Descriptor&) = delete;
  Descriptor(Descriptor&& previous) noexcept : value(previous.value) { previous.value = -1; }
  ~Descriptor() { if (value >= 0) close(value); }
  int fd() const { return value; }
  void finish() {
    const int used = value;
    value = -1;
    require(close(used) == 0, "close");
  }
 private:
  int value;
};

Descriptor below(int parent, const char* name, int flags, mode_t mode = 0) {
  open_how how{};
  how.flags = static_cast<uint64_t>(flags | O_NOFOLLOW | O_CLOEXEC);
  how.mode = mode;
  how.resolve = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
  return Descriptor(static_cast<int>(syscall(SYS_openat2, parent, name, &how, sizeof(how))));
}

struct stat identify(int fd) {
  struct stat entry{};
  require(fstat(fd, &entry) == 0, "stat");
  return entry;
}

struct stat locate(int parent, const char* name) {
  struct stat entry{};
  require(fstatat(parent, name, &entry, AT_SYMLINK_NOFOLLOW) == 0, "rebind");
  return entry;
}

bool same_node(const struct stat& left, const struct stat& right) {
  return left.st_dev == right.st_dev && left.st_ino == right.st_ino && left.st_mode == right.st_mode
    && left.st_uid == right.st_uid && left.st_gid == right.st_gid;
}

void verify_directory(const struct stat& entry, bool private_directory) {
  require(S_ISDIR(entry.st_mode) && entry.st_uid == 0 && entry.st_gid == 0 && (entry.st_mode & 07022) == 0
    && (!private_directory || (entry.st_mode & 07777) == 0700), "directory");
}

void verify_file(const struct stat& entry, size_t bytes) {
  require(S_ISREG(entry.st_mode) && entry.st_uid == 0 && entry.st_gid == 0 && (entry.st_mode & 07777) == 0600
    && entry.st_nlink == 1 && entry.st_size == static_cast<off_t>(bytes), "file");
}

Descriptor directory(int parent, const char* name, bool private_directory) {
  auto opened = below(parent, name, O_RDONLY | O_DIRECTORY | O_NOATIME);
  verify_directory(identify(opened.fd()), private_directory);
  return opened;
}

void rebind_directory(int parent, const char* name, int fd, bool private_directory) {
  const auto expected = identify(fd);
  auto named = below(parent, name, O_RDONLY | O_DIRECTORY | O_NOATIME);
  verify_directory(expected, private_directory);
  require(same_node(expected, identify(named.fd())), "directory changed");
  named.finish();
}

void inventory(int fd, std::vector<std::string> expected) {
  const int stream_fd = openat(fd, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NOATIME | O_CLOEXEC);
  require(stream_fd >= 0, "directory stream");
  DIR* stream = fdopendir(stream_fd);
  if (stream == nullptr) { close(stream_fd); throw Refusal{"directory stream"}; }
  std::vector<std::string> names;
  try {
    for (;;) {
      errno = 0;
      const auto* entry = readdir(stream);
      if (entry == nullptr) { require(errno == 0, "directory read"); break; }
      std::string name(entry->d_name);
      if (name == "." || name == "..") continue;
      require(names.size() < expected.size(), "unexpected entry");
      names.push_back(std::move(name));
    }
  } catch (...) { closedir(stream); throw; }
  require(closedir(stream) == 0, "directory close");
  std::sort(names.begin(), names.end());
  std::sort(expected.begin(), expected.end());
  require(names == expected, "directory membership");
}

bool read_only(int fd) {
  struct statvfs state{};
  require(fstatvfs(fd, &state) == 0, "mount flags");
  return (state.f_flag & ST_RDONLY) != 0;
}

void fixture_mount(int fd, int ancestor) {
  struct statfs state{};
  require(fstatfs(fd, &state) == 0 && state.f_type == TMPFS_MAGIC && !read_only(fd)
    && identify(fd).st_dev != identify(ancestor).st_dev, "isolated tmpfs required");
}

std::string read_bytes(int fd, size_t size) {
  std::string bytes(size, '\0');
  size_t offset = 0;
  for (unsigned interruptions = 0; offset < bytes.size();) {
    const auto count = read(fd, bytes.data() + offset, bytes.size() - offset);
    if (count < 0 && errno == EINTR && ++interruptions <= 8) continue;
    require(count > 0, "read bytes");
    offset += static_cast<size_t>(count);
  }
  return bytes;
}

void eof(int fd) {
  char extra{};
  require(read(fd, &extra, 1) == 0, "expected end of input");
}

struct BootstrapBytes { std::string prepared, genesis, committed; };

BootstrapBytes read_bootstrap_vectors() {
  const auto header = read_bytes(STDIN_FILENO, 12);
  const auto length = [&](size_t field) {
    uint32_t value = 0;
    for (size_t index = field; index < field + 4; ++index) value = (value << 8) | static_cast<uint8_t>(header[index]);
    require(value > 0 && value <= 65536, "fixture input size");
    return value;
  };
  BootstrapBytes bytes{ read_bytes(STDIN_FILENO, length(0)), read_bytes(STDIN_FILENO, length(4)), read_bytes(STDIN_FILENO, length(8)) };
  eof(STDIN_FILENO);
  return bytes;
}

std::string temporary(const char* prefix) {
  std::array<unsigned char, 16> data{};
  require(getrandom(data.data(), data.size(), 0) == static_cast<ssize_t>(data.size()), "temporary identity");
  data[6] = static_cast<unsigned char>((data[6] & 0x0f) | 0x40);
  data[8] = static_cast<unsigned char>((data[8] & 0x3f) | 0x80);
  const std::string hex = "0123456789abcdef";
  std::string name(prefix);
  for (size_t index = 0; index < data.size(); ++index) {
    if (index == 4 || index == 6 || index == 8 || index == 10) name += '-';
    name += hex[data[index] >> 4];
    name += hex[data[index] & 0x0f];
  }
  return name + ".tmp";
}

void write_bytes(int fd, const std::string& bytes) {
  size_t offset = 0;
  for (unsigned interruptions = 0; offset < bytes.size();) {
    const auto count = write(fd, bytes.data() + offset, bytes.size() - offset);
    if (count < 0 && errno == EINTR && ++interruptions <= 8) continue;
    require(count > 0, "write bytes");
    offset += static_cast<size_t>(count);
  }
}

void sync(int fd) { require(fsync(fd) == 0, "fsync"); }

void readback(int parent, const char* name, const struct stat& expected_identity, const std::string& bytes) {
  const auto named = locate(parent, name);
  verify_file(named, bytes.size());
  require(same_node(named, expected_identity), "file changed");
  auto input = below(parent, name, O_RDONLY | O_NOATIME | O_NONBLOCK);
  require(same_node(identify(input.fd()), named), "file changed");
  require(read_bytes(input.fd(), bytes.size()) == bytes, "readback bytes");
  eof(input.fd());
  const auto current = locate(parent, name);
  verify_file(current, bytes.size());
  require(same_node(current, expected_identity) && same_node(current, identify(input.fd())), "file changed");
  input.finish();
}

class FreshStore {
 public:
  void reopen() {
    auto root = Descriptor(open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    require(read_only(root.fd()), "read-only root required");
    verify_directory(identify(root.fd()), false);
    auto fixture = below(root.fd(), "fixture", O_RDONLY | O_DIRECTORY);
    require(read_only(fixture.fd()), "read-only fixture required");
    fixture.finish();
    auto etc = directory(root.fd(), "etc", false);
    auto config = directory(etc.fd(), "openmausbot", true);
    auto var = directory(root.fd(), "var", false);
    auto lib = directory(var.fd(), "lib", false);
    auto base = directory(lib.fd(), "openmausbot", true);
    fixture_mount(base.fd(), lib.fd());
    fixture_mount(config.fd(), etc.fd());
    require(identify(base.fd()).st_dev != identify(config.fd()).st_dev, "distinct fixture mounts required");
    auto fleet = directory(base.fd(), ".fleet", true);
    auto jobs = directory(fleet.fd(), "jobs", true);
    auto lock = below(fleet.fd(), "host.lock", O_RDWR | O_NONBLOCK);
    const auto lock_identity = identify(lock.fd());
    verify_file(lock_identity, 0);
    require(flock(lock.fd(), LOCK_EX | LOCK_NB) == 0, "lock");
    const auto bytes = read_bootstrap_vectors();
    auto registry = below(config.fd(), "fleet.json", O_RDONLY | O_NOATIME | O_NONBLOCK);
    auto bootstrap = below(fleet.fd(), "bootstrap.json", O_RDONLY | O_NOATIME | O_NONBLOCK);
    const auto registry_identity = identify(registry.fd());
    const auto bootstrap_identity = identify(bootstrap.fd());
    const auto admit = [&]() {
      rebind_directory(root.fd(), "etc", etc.fd(), false);
      rebind_directory(etc.fd(), "openmausbot", config.fd(), true);
      rebind_directory(root.fd(), "var", var.fd(), false);
      rebind_directory(var.fd(), "lib", lib.fd(), false);
      rebind_directory(lib.fd(), "openmausbot", base.fd(), true);
      rebind_directory(base.fd(), ".fleet", fleet.fd(), true);
      rebind_directory(fleet.fd(), "jobs", jobs.fd(), true);
      const auto named_lock = locate(fleet.fd(), "host.lock");
      verify_file(named_lock, 0);
      require(same_node(named_lock, lock_identity) && same_node(named_lock, identify(lock.fd())), "lock changed");
      inventory(base.fd(), {".fleet"});
      inventory(fleet.fd(), {"bootstrap.json", "host.lock", "jobs"});
      inventory(jobs.fd(), {});
      inventory(config.fd(), {"fleet.json"});
      readback(config.fd(), "fleet.json", registry_identity, bytes.genesis);
      readback(fleet.fd(), "bootstrap.json", bootstrap_identity, bytes.committed);
      require(same_node(registry_identity, identify(registry.fd())) && same_node(bootstrap_identity, identify(bootstrap.fd())), "metadata changed");
    };
    admit();
    for (const auto fd : {lock.fd(), registry.fd(), bootstrap.fd(), jobs.fd(), fleet.fd(), config.fd(), base.fd()}) sync(fd);
    admit();
    if (fixture_readback) fixture_readback("reopened");
  }

  void create(bool& unacknowledged) {
    auto root = Descriptor(open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    require(read_only(root.fd()), "read-only root required");
    verify_directory(identify(root.fd()), false);
    auto fixture = below(root.fd(), "fixture", O_RDONLY | O_DIRECTORY);
    require(read_only(fixture.fd()), "read-only fixture required");
    fixture.finish();
    auto etc = directory(root.fd(), "etc", false);
    auto config = directory(etc.fd(), "openmausbot", true);
    auto var = directory(root.fd(), "var", false);
    auto lib = directory(var.fd(), "lib", false);
    auto base = directory(lib.fd(), "openmausbot", true);
    fixture_mount(base.fd(), lib.fd());
    fixture_mount(config.fd(), etc.fd());
    require(identify(base.fd()).st_dev != identify(config.fd()).st_dev, "distinct fixture mounts required");
    inventory(config.fd(), {});
    inventory(base.fd(), {});
    const auto bytes = read_bootstrap_vectors();
    const std::string stage = temporary(".fleet-install-");
    require(mkdirat(base.fd(), stage.c_str(), 0700) == 0, "create stage");
    auto fleet = directory(base.fd(), stage.c_str(), true);
    require(mkdirat(fleet.fd(), "jobs", 0700) == 0, "create jobs");
    auto jobs = directory(fleet.fd(), "jobs", true);
    auto lock = below(fleet.fd(), "host.lock", O_RDWR | O_CREAT | O_EXCL, 0600);
    const auto lock_identity = identify(lock.fd());
    verify_file(lock_identity, 0);
    require(flock(lock.fd(), LOCK_EX | LOCK_NB) == 0, "lock");

    const auto rebind = [&](const char* fleet_name) {
      rebind_directory(root.fd(), "etc", etc.fd(), false);
      rebind_directory(etc.fd(), "openmausbot", config.fd(), true);
      rebind_directory(root.fd(), "var", var.fd(), false);
      rebind_directory(var.fd(), "lib", lib.fd(), false);
      rebind_directory(lib.fd(), "openmausbot", base.fd(), true);
      rebind_directory(base.fd(), fleet_name, fleet.fd(), true);
      rebind_directory(fleet.fd(), "jobs", jobs.fd(), true);
      const auto named = locate(fleet.fd(), "host.lock");
      verify_file(named, 0);
      require(same_node(named, lock_identity) && same_node(named, identify(lock.fd())), "lock changed");
    };

    sync(lock.fd());
    sync(jobs.fd());
    sync(fleet.fd());
    rebind(stage.c_str());
    inventory(base.fd(), {stage});
    inventory(fleet.fd(), {"host.lock", "jobs"});
    inventory(jobs.fd(), {});
    inventory(config.fd(), {});
    unacknowledged = true;
    require(syscall(SYS_renameat2, base.fd(), stage.c_str(), base.fd(), ".fleet", RENAME_NOREPLACE) == 0, "publish namespace");
    sync(base.fd());

    const auto admit = [&](const char* phase, bool bootstrap, bool genesis) {
      rebind(".fleet");
      inventory(base.fd(), {".fleet"});
      inventory(jobs.fd(), {});
      inventory(fleet.fd(), bootstrap ? std::vector<std::string>{"bootstrap.json", "host.lock", "jobs"}
          : std::vector<std::string>{"host.lock", "jobs"});
      inventory(config.fd(), genesis ? std::vector<std::string>{"fleet.json"} : std::vector<std::string>{});
      if (fixture_readback) fixture_readback(phase);
      unacknowledged = false;
    };
    admit("namespace", false, false);

    const auto publish = [&](int parent, const char* name, const char* prefix, const std::string& content, bool replace, auto check_dependencies) {
      const std::string temp = temporary(prefix);
      auto file = below(parent, temp.c_str(), O_WRONLY | O_CREAT | O_EXCL, 0600);
      write_bytes(file.fd(), content);
      const auto written = identify(file.fd());
      verify_file(written, content.size());
      sync(file.fd());
      file.finish();
      rebind(".fleet");
      readback(parent, temp.c_str(), written, content);
      inventory(jobs.fd(), {});
      check_dependencies(temp);
      unacknowledged = true;
      require(syscall(SYS_renameat2, parent, temp.c_str(), parent, name, replace ? 0 : RENAME_NOREPLACE) == 0, "publish metadata");
      sync(parent);
      return written;
    };

    const auto prepared = publish(fleet.fd(), "bootstrap.json", ".bootstrap-", bytes.prepared, false, [&](const auto& temp) {
      inventory(fleet.fd(), {temp, "host.lock", "jobs"});
      inventory(config.fd(), {});
    });
    readback(fleet.fd(), "bootstrap.json", prepared, bytes.prepared);
    admit("prepared", true, false);
    const auto genesis = publish(config.fd(), "fleet.json", ".fleet-registry-", bytes.genesis, false, [&](const auto& temp) {
      inventory(fleet.fd(), {"bootstrap.json", "host.lock", "jobs"});
      inventory(config.fd(), {temp});
      readback(fleet.fd(), "bootstrap.json", prepared, bytes.prepared);
    });
    readback(fleet.fd(), "bootstrap.json", prepared, bytes.prepared);
    readback(config.fd(), "fleet.json", genesis, bytes.genesis);
    admit("genesis", true, true);
    const auto committed = publish(fleet.fd(), "bootstrap.json", ".bootstrap-", bytes.committed, true, [&](const auto& temp) {
      inventory(fleet.fd(), {temp, "bootstrap.json", "host.lock", "jobs"});
      inventory(config.fd(), {"fleet.json"});
      readback(config.fd(), "fleet.json", genesis, bytes.genesis);
      readback(fleet.fd(), "bootstrap.json", prepared, bytes.prepared);
    });
    readback(fleet.fd(), "bootstrap.json", committed, bytes.committed);
    readback(config.fd(), "fleet.json", genesis, bytes.genesis);
    admit("committed", true, true);
  }
};

}

int main(int argc, char** argv) {
  bool unacknowledged = false;
  try {
    char executable[128]{};
    const auto count = readlink("/proc/self/exe", executable, sizeof(executable));
    const bool reopen = argc == 2 && std::string(argv[1]) == "--reopen";
    const bool hold_exit = argc == 2 && std::string(argv[1]) == "--hold-exit";
    require((argc == 1 || reopen || hold_exit) && geteuid() == 0 && getegid() == 0 && getppid() == 1 && count > 0
      && std::string(executable, static_cast<size_t>(count)) == "/fixture/native/fleet-store-fresh", "fixture process required");
    umask(0077);
    if (reopen) FreshStore{}.reopen();
    else FreshStore{}.create(unacknowledged);
    if (hold_exit && fixture_readback) fixture_readback("released");
    return 0;
  } catch (const Refusal& failure) {
    std::fprintf(stderr, "%s: %s\n", unacknowledged ? "commit_unknown" : "unavailable", failure.reason);
  } catch (...) {
    std::fprintf(stderr, "%s\n", unacknowledged ? "commit_unknown" : "unavailable");
  }
  return unacknowledged ? 3 : 2;
}
