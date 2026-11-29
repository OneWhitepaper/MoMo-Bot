#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <node_api.h>
#include <dirent.h>
#include <fcntl.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <algorithm>
#include <array>
#include <cerrno>
#include <cstdint>
#include <cstring>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

#if !defined(__linux__) || !defined(__GLIBC__) || NAPI_VERSION != 8
#error Unsupported Fleet inspection build
#endif

namespace {
constexpr size_t mib = 1024 * 1024;
constexpr size_t job_limit = 8 * mib + 8192;
constexpr uint64_t resolution = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
constexpr uint64_t proc_resolution = resolution | RESOLVE_NO_XDEV;
struct Failure { const char* reason; };
[[noreturn]] void fail(const char* reason) { throw Failure{reason}; }

struct Identity {
  dev_t device;
  ino_t inode;
  mode_t mode;
  uid_t uid;
  gid_t gid;
  nlink_t links;
  off_t size;
  timespec modified;
  timespec changed;
};

Identity identity(const struct stat& stat) {
  return {stat.st_dev, stat.st_ino, stat.st_mode, stat.st_uid, stat.st_gid, stat.st_nlink,
    stat.st_size, stat.st_mtim, stat.st_ctim};
}
bool same(const Identity& a, const Identity& b) {
  return a.device == b.device && a.inode == b.inode && a.mode == b.mode && a.uid == b.uid && a.gid == b.gid
    && a.links == b.links && a.size == b.size && a.modified.tv_sec == b.modified.tv_sec
    && a.modified.tv_nsec == b.modified.tv_nsec && a.changed.tv_sec == b.changed.tv_sec && a.changed.tv_nsec == b.changed.tv_nsec;
}
Identity stat_fd(int fd) {
  struct stat value{};
  if (fstat(fd, &value) != 0) fail("snapshot_failed");
  return identity(value);
}
void safe_directory(const Identity& value, bool private_directory) {
  if (!S_ISDIR(value.mode) || value.uid != 0 || value.gid != 0 || (value.mode & 07022) != 0
    || (private_directory && (value.mode & 07777) != 0700)) fail("unsafe_store");
}
void safe_file(const Identity& value, size_t limit) {
  if (!S_ISREG(value.mode) || value.uid != 0 || value.gid != 0 || (value.mode & 07777) != 0600 || value.links != 1) fail("unsafe_store");
  if (value.size < 0 || static_cast<uint64_t>(value.size) > limit) fail("snapshot_limit");
}

class Descriptors {
 public:
  int lock = -1;
  int keep(int fd) {
    if (fd < 0) fail("snapshot_failed");
    try { values.insert(fd); } catch (...) { if (close(fd) != 0) fail("cleanup_failed"); throw; }
    return fd;
  }
  void forget(int fd) { values.erase(fd); }
  void close_one(int fd) {
    if (values.erase(fd) != 1) fail("snapshot_failed");
    if (close(fd) != 0) fail("cleanup_failed");
  }
  bool finish() noexcept {
    bool success = true;
    if (lock >= 0 && flock(lock, LOCK_UN) != 0) success = false;
    lock = -1;
    for (const int fd : values) if (close(fd) != 0) success = false;
    values.clear();
    return success;
  }
  ~Descriptors() { finish(); }
 private:
  std::set<int> values;
};

int open_beneath(int directory, const std::string& name, int flags, bool missing_layout = false, uint64_t resolve_flags = resolution) {
  struct open_how how{};
  how.flags = static_cast<uint64_t>(flags);
  how.resolve = resolve_flags;
  const int fd = static_cast<int>(syscall(SYS_openat2, directory, name.c_str(), &how, sizeof(how)));
  if (fd >= 0) return fd;
  if (errno == ENOSYS || errno == EINVAL || errno == E2BIG || errno == EOPNOTSUPP) fail("primitive_unavailable");
  if (errno == ELOOP || errno == ENOTDIR || errno == EXDEV) fail("unsafe_store");
  if (errno == ENOENT) fail(missing_layout ? "layout_unavailable" : "snapshot_changed");
  fail("snapshot_failed");
}

struct Anchor { int parent; std::string name; int fd; Identity observed; bool private_directory; };
struct ProcIdentity { dev_t device; ino_t inode; mode_t mode; uid_t uid; gid_t gid; uint64_t mount; };
struct ProcAnchor { int parent; std::string name; int fd; ProcIdentity observed; uint64_t resolve_flags; };

bool same_mount(const ProcIdentity& a, const ProcIdentity& b) { return a.device == b.device && a.mount == b.mount; }
bool same(const ProcIdentity& a, const ProcIdentity& b) {
  return same_mount(a, b) && a.inode == b.inode && a.mode == b.mode && a.uid == b.uid && a.gid == b.gid;
}
ProcIdentity proc_identity(int fd) {
  const Identity value = stat_fd(fd);
  safe_directory(value, false);
  struct statfs filesystem{};
  struct statx details{};
  if (fstatfs(fd, &filesystem) != 0 || filesystem.f_type != PROC_SUPER_MAGIC
    || statx(fd, "", AT_EMPTY_PATH, STATX_MNT_ID, &details) != 0 || !(details.stx_mask & STATX_MNT_ID)) fail("primitive_unavailable");
  return {value.device, value.inode, value.mode, value.uid, value.gid, details.stx_mnt_id};
}
void require_proc_self(int proc, const std::string& pid) {
  std::array<char, 64> self{};
  const ssize_t count = readlinkat(proc, "self", self.data(), self.size());
  if (count < 0 || static_cast<size_t>(count) != pid.size() || std::memcmp(self.data(), pid.data(), pid.size()) != 0) fail("primitive_unavailable");
}
struct Blob { Identity observed; std::vector<uint8_t> bytes; bool returned; };
using Files = std::map<std::string, Blob>;
struct DirectoryImage { std::vector<std::string> names; Files files; };
struct Image { DirectoryImage etc; DirectoryImage root; DirectoryImage jobs; };

class Inspection {
 public:
  explicit Inspection(Descriptors& descriptors) : descriptors(descriptors) {}
  Image capture() {
    const int root = open("/", O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (root < 0) fail("layout_unavailable");
    root_fd = descriptors.keep(root);
    const Identity root_stat = stat_fd(root_fd);
    safe_directory(root_stat, false);
    anchors.push_back({-1, "/", root_fd, root_stat, false});
    const int etc = directory(root_fd, "etc", false);
    etc_fd = directory(etc, "openmausbot", false);
    const int var = directory(root_fd, "var", false);
    const int lib = directory(var, "lib", false);
    const int base = directory(lib, "openmausbot", false);
    private_fd = directory(base, ".fleet", true);
    const int pinned_lock = descriptors.keep(open_beneath(private_fd, "host.lock", O_PATH | O_NOFOLLOW | O_CLOEXEC, true));
    lock_identity = stat_fd(pinned_lock);
    safe_file(lock_identity, 0);
    proc_fds = proc_directory();
    const int lock = reopen_file(pinned_lock, lock_identity);
    if (flock(lock, LOCK_EX | LOCK_NB) != 0) {
      if (errno == EWOULDBLOCK || errno == EAGAIN) fail("host_busy");
      if (errno == ENOSYS || errno == EOPNOTSUPP || errno == EINVAL || errno == EBADF) fail("primitive_unavailable");
      fail("snapshot_failed");
    }
    descriptors.lock = lock;
    bind_file(private_fd, "host.lock", lock_identity);
    if (!same(lock_identity, stat_fd(lock))) fail("snapshot_changed");
    jobs_fd = directory(private_fd, "jobs", true);
    Image image{scan_etc(nullptr), scan_private(nullptr), scan_jobs(nullptr)};
    scan_etc(&image.etc);
    scan_private(&image.root);
    scan_jobs(&image.jobs);
    for (const Anchor& anchor : anchors) rebind(anchor);
    for (const ProcAnchor& anchor : proc_anchors) rebind_proc(anchor);
    require_proc_self(proc_anchors[0].fd, proc_anchors[1].name);
    bind_file(private_fd, "host.lock", lock_identity);
    if (!same(lock_identity, stat_fd(lock)) || !same(lock_identity, stat_fd(pinned_lock))) fail("snapshot_changed");
    return image;
  }

 private:
  Descriptors& descriptors;
  std::vector<Anchor> anchors;
  std::array<ProcAnchor, 3> proc_anchors{};
  int root_fd = -1, etc_fd = -1, private_fd = -1, jobs_fd = -1, proc_fds = -1;
  Identity lock_identity{};

  int directory(int parent, const std::string& name, bool private_directory) {
    const int fd = descriptors.keep(open_beneath(parent, name, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, true));
    const Identity observed = stat_fd(fd);
    safe_directory(observed, private_directory);
    anchors.push_back({parent, name, fd, observed, private_directory});
    return fd;
  }
  void rebind(const Anchor& anchor) {
    const int fd = anchor.parent < 0 ? open("/", O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
      : open_beneath(anchor.parent, anchor.name, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, false);
    descriptors.keep(fd);
    const Identity current = stat_fd(fd);
    safe_directory(current, anchor.private_directory);
    if (!same(anchor.observed, current) || !same(anchor.observed, stat_fd(anchor.fd))) fail("snapshot_changed");
    descriptors.close_one(fd);
  }
  ProcAnchor proc_anchor(int parent, std::string name, uint64_t resolve_flags) {
    const int fd = descriptors.keep(open_beneath(parent, name, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, true, resolve_flags));
    return {parent, std::move(name), fd, proc_identity(fd), resolve_flags};
  }
  void rebind_proc(const ProcAnchor& anchor) {
    const int fd = descriptors.keep(open_beneath(anchor.parent, anchor.name, O_PATH | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, false, anchor.resolve_flags));
    if (!same(anchor.observed, proc_identity(fd)) || !same(anchor.observed, proc_identity(anchor.fd))) fail("snapshot_changed");
    descriptors.close_one(fd);
  }
  int proc_directory() {
    ProcAnchor proc = proc_anchor(root_fd, "proc", resolution);
    const std::string pid = std::to_string(getpid());
    require_proc_self(proc.fd, pid);
    ProcAnchor process = proc_anchor(proc.fd, pid, proc_resolution);
    ProcAnchor fds = proc_anchor(process.fd, "fd", proc_resolution);
    if (!same_mount(proc.observed, process.observed) || !same_mount(proc.observed, fds.observed)) fail("primitive_unavailable");
    const int fd = fds.fd;
    proc_anchors = {std::move(proc), std::move(process), std::move(fds)};
    return fd;
  }
  int reopen_file(int pinned, const Identity& expected) {
    const std::string number = std::to_string(pinned);
    const int raw = openat(proc_fds, number.c_str(), O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOATIME);
    if (raw < 0) fail(errno == EINVAL || errno == EOPNOTSUPP ? "primitive_unavailable" : "snapshot_failed");
    const int fd = descriptors.keep(raw);
    const Identity reopened = stat_fd(fd);
    safe_file(reopened, static_cast<size_t>(expected.size));
    if (!same(expected, reopened) || !same(expected, stat_fd(pinned))) fail("snapshot_changed");
    return fd;
  }
  void bind_file(int parent, const std::string& name, const Identity& expected) {
    struct stat path{};
    if (fstatat(parent, name.c_str(), &path, AT_SYMLINK_NOFOLLOW) != 0 || !same(expected, identity(path))) fail("snapshot_changed");
  }
  static bool valid_utf8(const std::string& text) {
    size_t cursor = 0;
    while (cursor < text.size()) {
      const uint8_t first = static_cast<uint8_t>(text[cursor++]);
      if (first < 0x80) continue;
      const size_t count = first >= 0xc2 && first <= 0xdf ? 1 : first >= 0xe0 && first <= 0xef ? 2 : first >= 0xf0 && first <= 0xf4 ? 3 : 0;
      if (count == 0 || cursor + count > text.size()) return false;
      const uint8_t second = static_cast<uint8_t>(text[cursor]);
      if ((first == 0xe0 && second < 0xa0) || (first == 0xed && second >= 0xa0)
        || (first == 0xf0 && second < 0x90) || (first == 0xf4 && second >= 0x90)) return false;
      for (size_t index = 0; index < count; index++) if ((static_cast<uint8_t>(text[cursor++]) & 0xc0) != 0x80) return false;
    }
    return true;
  }
  std::vector<std::string> names(int parent, size_t maximum) {
    const int fd = descriptors.keep(open_beneath(parent, ".", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC | O_NOATIME));
    if (!same(stat_fd(parent), stat_fd(fd))) fail("snapshot_changed");
    DIR* stream = fdopendir(fd);
    if (stream == nullptr) fail("snapshot_failed");
    descriptors.forget(fd);
    std::vector<std::string> result;
    size_t bytes = 0;
    try {
      for (;;) {
        errno = 0;
        const struct dirent* entry = readdir(stream);
        if (entry == nullptr) {
          if (errno != 0) fail("snapshot_failed");
          break;
        }
        const std::string name(entry->d_name);
        if (name == "." || name == "..") continue;
        if (!valid_utf8(name)) fail("unsafe_store");
        if (result.size() >= maximum || name.size() > mib - bytes) fail("snapshot_limit");
        bytes += name.size();
        result.push_back(name);
      }
    } catch (...) {
      if (closedir(stream) != 0) fail("cleanup_failed");
      throw;
    }
    if (closedir(stream) != 0) fail("cleanup_failed");
    std::sort(result.begin(), result.end());
    if (std::adjacent_find(result.begin(), result.end()) != result.end()) fail("snapshot_changed");
    return result;
  }
  static bool uuid(const std::string& text) {
    if (text.size() != 36 || text[14] < '1' || text[14] > '8' || std::string("89ab").find(text[19]) == std::string::npos) return false;
    for (size_t index = 0; index < text.size(); index++) {
      if (index == 8 || index == 13 || index == 18 || index == 23) { if (text[index] != '-') return false; }
      else if (!((text[index] >= '0' && text[index] <= '9') || (text[index] >= 'a' && text[index] <= 'f'))) return false;
    }
    return true;
  }
  static bool temp(const std::string& name, const std::string& prefix) {
    return name.size() == prefix.size() + 40 && name.compare(0, prefix.size(), prefix) == 0
      && name.compare(name.size() - 4, 4, ".tmp") == 0 && uuid(name.substr(prefix.size(), 36));
  }
  static bool job(const std::string& name) {
    return name.size() == 41 && name.compare(36, 5, ".json") == 0 && uuid(name.substr(0, 36));
  }
  static bool job_temp(const std::string& name) {
    return name.size() == 78 && name[0] == '.' && name[37] == '.' && name.compare(74, 4, ".tmp") == 0
      && uuid(name.substr(1, 36)) && uuid(name.substr(38, 36));
  }
  Blob read_file(int parent, const std::string& name, size_t maximum, bool returned, const Blob* prior) {
    const int pinned = descriptors.keep(open_beneath(parent, name, O_PATH | O_NOFOLLOW | O_CLOEXEC));
    const Identity initial = stat_fd(pinned);
    safe_file(initial, maximum);
    if (prior && !same(prior->observed, initial)) fail("snapshot_changed");
    const int fd = reopen_file(pinned, initial);
    Blob result{initial, {}, returned};
    if (!prior) result.bytes.reserve(static_cast<size_t>(initial.size));
    std::array<uint8_t, 65536> chunk{};
    size_t total = 0, interruptions = 0;
    for (;;) {
      const ssize_t count = pread(fd, chunk.data(), chunk.size(), static_cast<off_t>(total));
      if (count < 0) { if (errno == EINTR && ++interruptions <= 8) continue; fail("snapshot_failed"); }
      if (count == 0) break;
      const size_t size = static_cast<size_t>(count);
      if (size > chunk.size() || size > maximum - total || total + size > static_cast<size_t>(initial.size)) fail("snapshot_changed");
      if (prior) {
        if (total + size > prior->bytes.size() || !std::equal(chunk.begin(), chunk.begin() + size, prior->bytes.begin() + total)) fail("snapshot_changed");
      } else result.bytes.insert(result.bytes.end(), chunk.begin(), chunk.begin() + size);
      total += size;
    }
    if (total != static_cast<size_t>(initial.size) || (prior && total != prior->bytes.size())
      || !same(initial, stat_fd(fd)) || !same(initial, stat_fd(pinned))) fail("snapshot_changed");
    bind_file(parent, name, initial);
    descriptors.close_one(fd);
    descriptors.close_one(pinned);
    return result;
  }
  static void add(size_t& total, size_t value, size_t maximum) {
    if (value > maximum - total) fail("snapshot_limit");
    total += value;
  }
  void collect(DirectoryImage& result, const DirectoryImage* prior, int parent, const std::string& name, size_t maximum,
    bool returned, size_t& total, size_t aggregate) {
    const Blob* previous = nullptr;
    if (prior) {
      const auto found = prior->files.find(name);
      if (found == prior->files.end()) fail("snapshot_changed");
      previous = &found->second;
    }
    if (total > aggregate) fail("snapshot_limit");
    Blob file = read_file(parent, name, std::min(maximum, aggregate - total), returned, previous);
    add(total, static_cast<size_t>(file.observed.size), aggregate);
    if (!prior) result.files.emplace(name, std::move(file));
  }
  DirectoryImage scan_etc(const DirectoryImage* prior) {
    DirectoryImage result{names(etc_fd, 4096), {}};
    if (prior && result.names != prior->names) fail("snapshot_changed");
    size_t temporary_bytes = 0, temporary_count = 0, registry_bytes = 0;
    for (const std::string& name : result.names) {
      if (name == "fleet.json") collect(result, prior, etc_fd, name, 8 * mib, true, registry_bytes, 8 * mib);
      else if (temp(name, ".fleet-registry-")) {
        if (++temporary_count > 128) fail("snapshot_limit");
        collect(result, prior, etc_fd, name, 8 * mib, false, temporary_bytes, 8 * mib);
      }
    }
    return result;
  }
  DirectoryImage scan_private(const DirectoryImage* prior) {
    DirectoryImage result{names(private_fd, 128), {}};
    if (prior && result.names != prior->names) fail("snapshot_changed");
    size_t temporary_bytes = 0, total = 0;
    bool lock = false, jobs = false;
    for (const std::string& name : result.names) {
      if (name == "jobs") {
        bind_file(private_fd, name, stat_fd(jobs_fd));
        jobs = true;
        continue;
      }
      if (name == "host.lock") {
        bind_file(private_fd, name, lock_identity);
        collect(result, prior, private_fd, name, 0, false, total, 64 * mib);
        lock = true;
      } else if (name == "bootstrap.json") collect(result, prior, private_fd, name, 24 * mib, true, total, 64 * mib);
      else if (temp(name, ".bootstrap-")) {
        size_t selected = 0;
        if (temporary_bytes > 32 * mib || total > 64 * mib) fail("snapshot_limit");
        const size_t maximum = std::min({24 * mib, 32 * mib - temporary_bytes, 64 * mib - total});
        collect(result, prior, private_fd, name, maximum, false, selected, maximum);
        add(temporary_bytes, selected, 32 * mib);
        add(total, selected, 64 * mib);
      } else fail("unsafe_store");
    }
    if (!lock || !jobs) fail("layout_unavailable");
    return result;
  }
  DirectoryImage scan_jobs(const DirectoryImage* prior) {
    DirectoryImage result{names(jobs_fd, 10000), {}};
    if (prior && result.names != prior->names) fail("snapshot_changed");
    size_t total = 0;
    for (const std::string& name : result.names) {
      const bool returned = job(name);
      if (!returned && !job_temp(name)) fail("unsafe_store");
      collect(result, prior, jobs_fd, name, job_limit, returned, total, 64 * mib);
    }
    return result;
  }
};

void checked(napi_status status) { if (status != napi_ok) fail("snapshot_failed"); }
napi_value text(napi_env env, const char* value) {
  napi_value result;
  checked(napi_create_string_utf8(env, value, NAPI_AUTO_LENGTH, &result));
  return result;
}
void property(napi_env env, napi_value object, const char* name, napi_value value) { checked(napi_set_named_property(env, object, name, value)); }
napi_value object(napi_env env) { napi_value result; checked(napi_create_object(env, &result)); return result; }
napi_value absent(napi_env env) { napi_value result; checked(napi_get_null(env, &result)); return result; }
napi_value unavailable(napi_env env, const char* reason) {
  napi_value result = object(env);
  property(env, result, "status", text(env, "unavailable"));
  property(env, result, "reason", text(env, reason));
  return result;
}
napi_value buffer(napi_env env, const std::vector<uint8_t>& bytes) {
  napi_value result;
  checked(napi_create_buffer_copy(env, bytes.size(), bytes.empty() ? nullptr : bytes.data(), nullptr, &result));
  return result;
}
napi_value selected(napi_env env, const Files& files, const char* name) {
  const auto file = files.find(name);
  return file == files.end() ? absent(env) : buffer(env, file->second.bytes);
}
napi_value output(napi_env env, const Image& image) {
  napi_value result = object(env), jobs;
  checked(napi_create_array(env, &jobs));
  uint32_t index = 0;
  for (const auto& item : image.jobs.files) {
    if (!item.second.returned) continue;
    napi_value job = object(env);
    const std::string id = item.first.substr(0, 36);
    property(env, job, "operationId", text(env, id.c_str()));
    property(env, job, "bytes", buffer(env, item.second.bytes));
    checked(napi_set_element(env, jobs, index++, job));
  }
  property(env, result, "status", text(env, "snapshot"));
  property(env, result, "current", selected(env, image.etc.files, "fleet.json"));
  property(env, result, "bootstrap", selected(env, image.root.files, "bootstrap.json"));
  property(env, result, "jobs", jobs);
  return result;
}
napi_value inspect(napi_env env, napi_callback_info info) {
  try {
    size_t count = 1;
    napi_value arg;
    checked(napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr));
    if (count != 0) return unavailable(env, "arguments_not_supported");
    if (geteuid() != 0 || getegid() != 0) return unavailable(env, "root_required");
    Descriptors descriptors;
    Image image;
    const char* failure = nullptr;
    try { image = Inspection(descriptors).capture(); }
    catch (const Failure& error) { failure = error.reason; }
    catch (...) { failure = "snapshot_failed"; }
    if (!descriptors.finish()) failure = "cleanup_failed";
    return failure ? unavailable(env, failure) : output(env, image);
  } catch (...) {
    napi_throw_error(env, nullptr, "Fleet inspection unavailable");
    return nullptr;
  }
}
napi_value initialize(napi_env env, napi_value exports) {
  const napi_property_descriptor method = {"snapshot", nullptr, inspect, nullptr, nullptr, nullptr, napi_default, nullptr};
  if (napi_define_properties(env, exports, 1, &method) != napi_ok) {
    napi_throw_error(env, nullptr, "Fleet inspection unavailable");
    return nullptr;
  }
  return exports;
}
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
