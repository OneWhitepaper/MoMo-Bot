#include <dlfcn.h>
#include <sys/socket.h>
#include <poll.h>
#include <cstdlib>
#include <cstring>

#include <linux/if_alg.h>
#include "diagnostic-wire.hh"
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
#include <memory>
#include <sstream>
#include <sys/un.h>
#include <sys/sysmacros.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <signal.h>
#include <time.h>
#include <cstdio>
#include <string>
#include <vector>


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

struct BootstrapBytes { std::string prepared, genesis, committed, installation, parent; };

BootstrapBytes read_bootstrap_vectors() {
  const auto header = read_bytes(STDIN_FILENO, 20);
  const auto length = [&](size_t field) {
    uint32_t value = 0;
    for (size_t index = field; index < field + 4; ++index) value = (value << 8) | static_cast<uint8_t>(header[index]);
    require(value > 0 && value <= 65536, "input size");
    return value;
  };
  BootstrapBytes bytes{ read_bytes(STDIN_FILENO, length(0)), read_bytes(STDIN_FILENO, length(4)), read_bytes(STDIN_FILENO, length(8)),
    read_bytes(STDIN_FILENO, length(12)), read_bytes(STDIN_FILENO, length(16)) };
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

#include "manager.hh"
#include "diagnostic-channel.hh"

class SystemdStore {
 public:
  void create(bool& unacknowledged, Manager& manager) {
    auto root = Descriptor(open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    verify_directory(identify(root.fd()), false);
    auto etc = directory(root.fd(), "etc", false);
    auto var = directory(root.fd(), "var", false);
    auto lib = directory(var.fd(), "lib", false);
    const auto absent = [](int parent, const char* name) {
      struct stat state{};
      require(fstatat(parent, name, &state, AT_SYMLINK_NOFOLLOW) != 0 && errno == ENOENT, "retirement_required");
    };
    const auto pristine = [&]() {
      absent(etc.fd(), "openmausbot");
      absent(lib.fd(), "openmausbot");
      auto run = directory(root.fd(), "run", false);
      absent(run.fd(), "openmausbot");
      manager.legacy_files(true);
      manager.validate();
    };
    pristine();
    absent(lib.fd(), ".momo-fleet-install.lock");
    absent(lib.fd(), ".momo-fleet-install.json");
    const auto bytes = read_bootstrap_vectors();
    require(bytes.parent.find("\"pid\":" + std::to_string(getppid()) + ",") != std::string::npos, "parent_mismatch");
    auto installation_lock = below(lib.fd(), ".momo-fleet-install.lock", O_RDWR | O_CREAT | O_EXCL, 0600);
    verify_file(identify(installation_lock.fd()), 0);
    require(flock(installation_lock.fd(), LOCK_EX | LOCK_NB) == 0, "lock");
    sync(installation_lock.fd());
    sync(lib.fd());
    pristine();
    auto journal = below(lib.fd(), ".momo-fleet-install.json", O_WRONLY | O_CREAT | O_EXCL, 0600);
    const std::string intent = "{\"phase\":\"prepared\",\"installation\":" + bytes.installation.substr(0, bytes.installation.size() - 1) + "}\n";
    write_bytes(journal.fd(), intent); sync(journal.fd()); sync(lib.fd());
    readback(lib.fd(), ".momo-fleet-install.json", identify(journal.fd()), intent);
    require(mkdirat(etc.fd(), "openmausbot", 0700) == 0, "create config");
    auto config = directory(etc.fd(), "openmausbot", true);
    sync(config.fd()); sync(etc.fd());
    require(mkdirat(lib.fd(), "openmausbot", 0755) == 0, "create base");
    auto base = directory(lib.fd(), "openmausbot", false);
    require(fchmod(base.fd(), 0755) == 0 && (identify(base.fd()).st_mode & 07777) == 0755, "base mode");
    sync(base.fd()); sync(lib.fd());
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
      rebind_directory(lib.fd(), "openmausbot", base.fd(), false);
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

    const auto admit = [&](bool bootstrap, bool genesis) {
      rebind(".fleet");
      inventory(base.fd(), {".fleet"});
      inventory(jobs.fd(), {});
      inventory(fleet.fd(), bootstrap ? std::vector<std::string>{"bootstrap.json", "host.lock", "jobs"}
          : std::vector<std::string>{"host.lock", "jobs"});
      inventory(config.fd(), genesis ? std::vector<std::string>{"fleet.json"} : std::vector<std::string>{});
      unacknowledged = false;
    };
    admit(false, false);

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
    admit(true, false);
    const auto genesis = publish(config.fd(), "fleet.json", ".fleet-registry-", bytes.genesis, false, [&](const auto& temp) {
      inventory(fleet.fd(), {"bootstrap.json", "host.lock", "jobs"});
      inventory(config.fd(), {temp});
      readback(fleet.fd(), "bootstrap.json", prepared, bytes.prepared);
    });
    readback(fleet.fd(), "bootstrap.json", prepared, bytes.prepared);
    readback(config.fd(), "fleet.json", genesis, bytes.genesis);
    admit(true, true);
    const auto committed = publish(fleet.fd(), "bootstrap.json", ".bootstrap-", bytes.committed, true, [&](const auto& temp) {
      inventory(fleet.fd(), {temp, "bootstrap.json", "host.lock", "jobs"});
      inventory(config.fd(), {"fleet.json"});
      readback(config.fd(), "fleet.json", genesis, bytes.genesis);
      readback(fleet.fd(), "bootstrap.json", prepared, bytes.prepared);
    });
    readback(fleet.fd(), "bootstrap.json", committed, bytes.committed);
    readback(config.fd(), "fleet.json", genesis, bytes.genesis);
    admit(true, true);
    std::string installed = bytes.installation;
    require(installed.size() > 2 && installed.substr(installed.size() - 2) == "}\n", "installation format");
    installed.resize(installed.size() - 2);
    installed += ",\"ancestry\":[";
    bool first = true;
    for (const auto fd : {root.fd(), etc.fd(), var.fd(), lib.fd(), config.fd(), base.fd(), fleet.fd(), jobs.fd(), installation_lock.fd(), lock.fd()}) {
      const auto state = identify(fd);
      if (!first) installed += ",";
      first = false;
      installed += "\"" + std::to_string(state.st_dev) + ":" + std::to_string(state.st_ino) + ":" + std::to_string(state.st_mode)
        + ":" + std::to_string(state.st_uid) + ":" + std::to_string(state.st_gid) + "\"";
    }
    installed += "]}\n";
    const auto publish_authority = [&](const char* name, const std::string& content) {
      rebind(".fleet");
      auto file = below(config.fd(), name, O_WRONLY | O_CREAT | O_EXCL, 0600);
      write_bytes(file.fd(), content);
      const auto written = identify(file.fd());
      verify_file(written, content.size());
      sync(file.fd());
      file.finish();
      sync(config.fd());
      readback(config.fd(), name, written, content);
      rebind(".fleet");
    };
    publish_authority("fleet-install.json", installed);
    publish_authority("fleet-parent.json", bytes.parent);
    const std::string journal_temp = temporary(".momo-fleet-install-");
    auto completed = below(lib.fd(), journal_temp.c_str(), O_WRONLY | O_CREAT | O_EXCL, 0600);
    const std::string receipt = "{\"phase\":\"committed\",\"installation\":" + installed.substr(0, installed.size() - 1) + "}\n";
    write_bytes(completed.fd(), receipt); sync(completed.fd());
    readback(lib.fd(), journal_temp.c_str(), identify(completed.fd()), receipt);
    readback(lib.fd(), ".momo-fleet-install.json", identify(journal.fd()), intent);
    require(renameat(lib.fd(), journal_temp.c_str(), lib.fd(), ".momo-fleet-install.json") == 0, "publish installation");
    sync(lib.fd());
    readback(lib.fd(), ".momo-fleet-install.json", identify(completed.fd()), receipt);
    inventory(config.fd(), {"fleet.json", "fleet-install.json", "fleet-parent.json"});
    for (const auto fd : {jobs.fd(), fleet.fd(), base.fd(), config.fd(), lib.fd(), var.fd(), etc.fd(), root.fd()}) sync(fd);
    rebind(".fleet");
    unacknowledged = false;
    for (const auto fd : {root.fd(), etc.fd(), var.fd(), lib.fd(), config.fd(), base.fd(), fleet.fd(), jobs.fd(), installation_lock.fd()}) {
      retained.emplace_back(dup(fd));
    }
    const std::array<const char*, 9> paths = {"/", "/etc", "/var", "/var/lib", "/etc/openmausbot", "/var/lib/openmausbot",
      "/var/lib/openmausbot/.fleet", "/var/lib/openmausbot/.fleet/jobs", "/var/lib/.momo-fleet-install.lock"};
    for (size_t index = 0; index < paths.size(); ++index) names.emplace_back(paths[index]);
  }
  void validate() {
    for (size_t at = 0; at < retained.size(); ++at) {
      auto named = Descriptor(open(names[at].c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC));
      require(same_node(identify(retained[at].fd()), identify(named.fd())), "installation_rebound");
    }
  }
 private:
  std::vector<Descriptor> retained;
  std::vector<std::string> names;
};

class ExistingSystemdStore {
 public:
  void acquire() {
    retain("/", false);
    for (const auto path : {"/etc", "/var", "/var/lib", "/etc/openmausbot", "/var/lib/openmausbot",
      "/var/lib/openmausbot/.fleet", "/var/lib/openmausbot/.fleet/jobs"}) retain(path, std::string(path) != "/var/lib/openmausbot");
    auto lock = Descriptor(open("/var/lib/.momo-fleet-install.lock", O_RDWR | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC));
    verify_file(identify(lock.fd()), 0);
    require(flock(lock.fd(), LOCK_EX | LOCK_NB) == 0, "installation_busy");
    names.emplace_back("/var/lib/.momo-fleet-install.lock"); retained.emplace_back(std::move(lock));
    validate();
  }
  void publish() {
    const auto header = read_bytes(STDIN_FILENO, 28);
    std::vector<std::string> chunks;
    for (size_t at = 0; at < 28; at += 4) {
      uint32_t length = 0;
      for (size_t byte = at; byte < at + 4; ++byte) length = (length << 8) | static_cast<uint8_t>(header[byte]);
      require(length <= 65536 && (length > 0 || at == 24), "input size");
      chunks.push_back(read_bytes(STDIN_FILENO, length));
    }
    eof(STDIN_FILENO); validate();
    auto config = Descriptor(open("/etc/openmausbot", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    auto lib = Descriptor(open("/var/lib", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    compare(config.fd(), "fleet-install.json", chunks[0]);
    compare(config.fd(), "fleet-parent.json", chunks[1]);
    compare(lib.fd(), ".momo-fleet-install.json", chunks[2]);
    replace(lib.fd(), ".momo-fleet-parent-rebind.json", chunks[6], chunks[3]);
    replace(config.fd(), "fleet-parent.json", chunks[1], chunks[5]);
    replace(lib.fd(), ".momo-fleet-parent-rebind.json", chunks[3], chunks[4]);
    compare(config.fd(), "fleet-install.json", chunks[0]);
    compare(lib.fd(), ".momo-fleet-install.json", chunks[2]);
    validate();
  }
  void validate() {
    for (size_t at = 0; at < retained.size(); ++at) {
      auto named = Descriptor(open(names[at].c_str(), O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC));
      require(same_node(identify(retained[at].fd()), identify(named.fd())), "installation_rebound");
    }
  }
 private:
  std::vector<Descriptor> retained;
  std::vector<std::string> names;
  void retain(const char* path, bool private_directory) {
    auto fd = Descriptor(open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC));
    const bool owned_private = std::string(path) == "/etc/openmausbot" || std::string(path) == "/var/lib/openmausbot/.fleet"
      || std::string(path) == "/var/lib/openmausbot/.fleet/jobs";
    verify_directory(identify(fd.fd()), private_directory && owned_private);
    retained.emplace_back(std::move(fd)); names.emplace_back(path);
  }
  void compare(int parent, const char* name, const std::string& expected) {
    if (expected.empty()) {
      struct stat state{};
      require(fstatat(parent, name, &state, AT_SYMLINK_NOFOLLOW) != 0 && errno == ENOENT, "rebind_conflict");
    } else readback(parent, name, locate(parent, name), expected);
  }
  void replace(int parent, const char* name, const std::string& expected, const std::string& next) {
    validate(); compare(parent, name, expected);
    const auto temp = temporary(".momo-rebind-");
    auto file = below(parent, temp.c_str(), O_WRONLY | O_CREAT | O_EXCL, 0600);
    write_bytes(file.fd(), next); sync(file.fd());
    const auto identity = identify(file.fd()); file.finish();
    readback(parent, temp.c_str(), identity, next); validate(); compare(parent, name, expected);
    require(syscall(SYS_renameat2, parent, temp.c_str(), parent, name, expected.empty() ? RENAME_NOREPLACE : 0) == 0, "rebind_unknown");
    sync(parent); readback(parent, name, identity, next); validate();
  }
};

template<typename Store>
void monitor(Store& store, Manager& manager, pid_t main_pid, DiagnosticSocket* diagnostic = nullptr) {
  for (;;) {
    pollfd inputs[]={{3,POLLIN,0},{diagnostic ? diagnostic->fd() : -1,POLLIN,0}};
    const auto result = poll(inputs, 2, 100);
    const auto& control=inputs[0];
    require(result >= 0, "monitor_poll");
    if (control.revents) {
      char request{};
      require((control.revents & POLLIN) != 0 && (control.revents & (POLLERR | POLLNVAL)) == 0 && read(3, &request, 1) == 1 && request == 'Q' && getppid() == main_pid, "monitor_control");
      return;
    }
    require(getppid() == main_pid, "parent_lost");
    if(diagnostic && inputs[1].revents){
      require(inputs[1].revents==POLLIN,"diagnostic_listener");
      diagnostic->serve(main_pid,manager,[&]{store.validate();manager.legacy_files(true);manager.validate();});
    }
    try { store.validate(); manager.legacy_files(true); manager.validate(); if(diagnostic)diagnostic->retained(); }
    catch (const Refusal&) {
      if (!manager.own_stop_pending()) throw;
      pollfd joining{3, POLLIN, 0};
      require(poll(&joining, 1, 17000) > 0 && (joining.revents & POLLIN) != 0, "stop_join_timeout");
      char request{};
      require(read(3, &request, 1) == 1 && request == 'Q' && getppid() == main_pid, "stop_join_failed");
      return;
    }
  }
}

}

namespace {
std::string command(pid_t pid) {
  const auto path = "/proc/" + std::to_string(pid) + "/cmdline";
  auto opened = Descriptor(open(path.c_str(), O_RDONLY | O_CLOEXEC));
  std::array<char, 512> bytes{};
  const auto length = read(opened.fd(), bytes.data(), bytes.size());
  require(length > 0 && length < static_cast<ssize_t>(bytes.size()), "process_command");
  return std::string(bytes.data(), static_cast<size_t>(length));
}
pid_t parent_pid(pid_t pid) {
  const auto path = "/proc/" + std::to_string(pid) + "/stat";
  auto opened = Descriptor(open(path.c_str(), O_RDONLY | O_CLOEXEC));
  std::array<char, 4096> bytes{};
  const auto length = read(opened.fd(), bytes.data(), bytes.size());
  require(length > 0 && length < static_cast<ssize_t>(bytes.size()), "process_stat");
  std::string text(bytes.data(), static_cast<size_t>(length));
  const auto at = text.rfind(')');
  require(at != std::string::npos, "process_stat");
  char state{}; int parent = 0;
  require(std::sscanf(text.c_str() + at + 1, " %c %d", &state, &parent) == 2 && parent > 0, "process_parent");
  return parent;
}
std::string expected(const char* role) {
  return std::string("/usr/local/bin/node") + '\0' + "/opt/openmausbot/fleet/server/fleet-systemd/" + role + ".ts" + '\0';
}
}
int main(int argc, char** argv) {
  bool unacknowledged = false;
  try {
    const bool worker = argc == 2 && std::string(argv[1]) == "inspect-worker";
    const bool parent = argc == 2 && std::string(argv[1]) == "inspect-parent";
    const bool existing_parent = argc == 2 && std::string(argv[1]) == "inspect-existing-parent";
    const bool reopening = argc == 2 && std::string(argv[1]) == "reopen";
    require((argc == 1 || worker || parent || existing_parent || reopening) && geteuid() == 0 && getegid() == 0, "root_required");
    std::array<char, 256> executable{};
    const auto count = readlink("/proc/self/exe", executable.data(), executable.size());
    require(count > 0 && std::string(executable.data(), static_cast<size_t>(count)) ==
      "/opt/openmausbot/fleet/server/native/fleet-systemd/linux-arm64-gnu/fleet-systemd-install", "installation_unavailable");
    const pid_t caller = getppid();
    require(command(caller) == expected(worker ? "fleet-owned-worker" : "parent"), "parent_mismatch");
    const pid_t main_pid = worker ? parent_pid(caller) : caller;
    require(command(main_pid) == expected("parent") && parent_pid(main_pid) == 1, "parent_mismatch");
    Manager manager(main_pid);
    manager.validate();
    if (worker || parent || existing_parent) {
      manager.legacy_files(worker || existing_parent);
      std::puts(manager.record().c_str());
      return 0;
    }
    if (reopening) {
      manager.legacy_files(true);
      ExistingSystemdStore existing;
      existing.acquire();
      std::puts(("{\"type\":\"locked\",\"manager\":" + manager.record() + "}").c_str()); std::fflush(stdout);
      umask(0077); existing.publish(); manager.arm();
      DiagnosticSelector selector;
      auto diagnostic=selector.diagnostic() ? std::make_unique<DiagnosticSocket>(selector) : nullptr;
      std::puts(("{\"type\":\"reopened\",\"manager\":" + manager.record() + "}").c_str()); std::fflush(stdout);
      monitor(existing, manager, main_pid, diagnostic.get());
      return 0;
    }
    manager.legacy_files(false);
    for (const auto path : {"/etc/openmausbot", "/var/lib/openmausbot", "/run/openmausbot", "/var/lib/.momo-fleet-install.lock", "/var/lib/.momo-fleet-install.json"}) {
      struct stat state{};
      require(lstat(path, &state) != 0 && errno == ENOENT, "retirement_required");
    }
    manager.mask();
    umask(0077);
    SystemdStore store;
    store.create(unacknowledged, manager);
    store.validate(); manager.arm();
    std::puts(("{\"type\":\"installed\",\"manager\":" + manager.record() + "}").c_str());
    std::fflush(stdout);
    monitor(store, manager, main_pid);
    return 0;
  } catch (const Refusal& failure) {
    std::fprintf(stderr, "%s: %s\n", unacknowledged ? "commit_unknown" : "unavailable", failure.reason);
  } catch (...) {
    std::fprintf(stderr, "%s\n", unacknowledged ? "commit_unknown" : "unavailable");
  }
  return unacknowledged ? 3 : 2;
}
