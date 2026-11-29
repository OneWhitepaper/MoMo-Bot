#include <node_api.h>
#include <linux/fs.h>
#include <linux/magic.h>
#include <linux/openat2.h>
#include <sys/file.h>
#include <sys/random.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <dirent.h>
#include <fcntl.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cerrno>
#include <cstdint>
#include <cstring>
#include <map>
#include <memory>
#include <string>
#include <vector>

namespace {
constexpr size_t mib = 1024 * 1024;
constexpr uint64_t resolution = RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS;
struct Failure { const char* reason; };
void require(bool value, const char* reason) { if (!value) throw Failure{reason}; }

struct Identity {
  dev_t device; ino_t inode; mode_t mode; uid_t uid; gid_t gid; nlink_t links; off_t size;
  timespec modified; timespec changed;
};
Identity identify(int fd) {
  struct stat stat{};
  require(fstat(fd, &stat) == 0, "stat_failed");
  return {stat.st_dev, stat.st_ino, stat.st_mode, stat.st_uid, stat.st_gid, stat.st_nlink, stat.st_size, stat.st_mtim, stat.st_ctim};
}
bool same_node(const Identity& a, const Identity& b) {
  return a.device == b.device && a.inode == b.inode && a.mode == b.mode && a.uid == b.uid && a.gid == b.gid;
}
bool same_file(const Identity& a, const Identity& b) {
  return same_node(a, b) && a.links == b.links && a.size == b.size
    && a.modified.tv_sec == b.modified.tv_sec && a.modified.tv_nsec == b.modified.tv_nsec
    && a.changed.tv_sec == b.changed.tv_sec && a.changed.tv_nsec == b.changed.tv_nsec;
}
void directory_type(const Identity& stat, bool private_directory) {
  require(S_ISDIR(stat.mode) && stat.uid == 0 && stat.gid == 0 && (stat.mode & 07022) == 0
    && (!private_directory || (stat.mode & 07777) == 0700), "unsafe_directory");
}
void file_type(const Identity& stat, size_t maximum) {
  require(S_ISREG(stat.mode) && stat.uid == 0 && stat.gid == 0 && (stat.mode & 07777) == 0600
    && stat.links == 1 && stat.size >= 0 && static_cast<uint64_t>(stat.size) <= maximum, "unsafe_file");
}
bool uuid(const std::string& value) {
  if (value.size() != 36 || value[14] < '1' || value[14] > '8' || std::string("89ab").find(value[19]) == std::string::npos) return false;
  for (size_t index = 0; index < value.size(); ++index) {
    if (index == 8 || index == 13 || index == 18 || index == 23) { if (value[index] != '-') return false; }
    else if (!((value[index] >= '0' && value[index] <= '9') || (value[index] >= 'a' && value[index] <= 'f'))) return false;
  }
  return true;
}

class Descriptor {
 public:
  explicit Descriptor(int value = -1) : value(value) {}
  Descriptor(const Descriptor&) = delete;
  Descriptor& operator=(const Descriptor&) = delete;
  Descriptor(Descriptor&& previous) noexcept : value(previous.value) { previous.value = -1; }
  Descriptor& operator=(Descriptor&& previous) noexcept {
    if (this != &previous) { finish(); value = previous.value; previous.value = -1; }
    return *this;
  }
  ~Descriptor() { if (value >= 0) close(value); }
  int fd() const { require(value >= 0, "session_closed"); return value; }
  bool finish() noexcept { const int used = value; value = -1; return used < 0 || close(used) == 0; }
 private:
  int value;
};

Descriptor below(int parent, const std::string& name, int flags, mode_t mode = 0) {
  open_how how{};
  how.flags = static_cast<uint64_t>(flags | O_NOFOLLOW | O_CLOEXEC);
  how.mode = mode;
  how.resolve = resolution;
  const int fd = static_cast<int>(syscall(SYS_openat2, parent, name.c_str(), &how, sizeof(how)));
  if (fd < 0) {
    if (errno == ENOSYS || errno == EINVAL || errno == E2BIG || errno == EOPNOTSUPP) throw Failure{"primitive_unavailable"};
    if (errno == ENOENT) throw Failure{"layout_unavailable"};
    throw Failure{"unsafe_store"};
  }
  return Descriptor(fd);
}

struct Anchor { int parent; std::string name; Descriptor descriptor; Identity identity; bool private_directory; };
struct Blob { Identity identity; std::vector<uint8_t> bytes; };
using Files = std::map<std::string, Blob>;
struct Snapshot { Blob current; Blob bootstrap; Files jobs; };

class Store {
 public:
  Store() {
    require(geteuid() == 0 && getegid() == 0, "root_required");
    const int raw = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NOATIME);
    require(raw >= 0, "layout_unavailable");
    Descriptor root(raw);
    const auto identity = identify(raw);
    directory_type(identity, false);
    anchors.push_back({-1, "/", std::move(root), identity, false});
    const int etc = directory(raw, "etc", false);
    config = directory(etc, "openmausbot", false);
    const int var = directory(raw, "var", false), lib = directory(var, "lib", false);
    const int base = directory(lib, "openmausbot", false);
    store = directory(base, ".fleet", true);
    jobs = directory(store, "jobs", true);
    proc = proc_directory(raw);
    auto pinned = below(store, "host.lock", O_PATH);
    lock_identity = identify(pinned.fd());
    file_type(lock_identity, 0);
    auto lock = reopen(pinned.fd(), lock_identity);
    if (flock(lock.fd(), LOCK_EX | LOCK_NB) != 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK) throw Failure{"host_busy"};
      throw Failure{"primitive_unavailable"};
    }
    lock_descriptor = std::make_unique<Descriptor>(std::move(lock));
    image = capture();
    verify();
  }
  ~Store() { finish(); }

  const Snapshot& snapshot() { active(); verify(); return image; }
  void synchronize() {
    active(); verify();
    sync_file(store, "host.lock", lock_identity, {});
    sync_file(config, "fleet.json", image.current.identity, image.current.bytes);
    sync_file(store, "bootstrap.json", image.bootstrap.identity, image.bootstrap.bytes);
    for (const auto& [name, blob] : image.jobs) sync_file(jobs, name, blob.identity, blob.bytes);
    for (auto entry = anchors.rbegin(); entry != anchors.rend(); ++entry) {
      require(fsync(entry->descriptor.fd()) == 0, "sync_failed");
    }
    verify();
    synchronized = true;
  }
  void replace_registry(const std::vector<uint8_t>& expected, const std::vector<uint8_t>& next) {
    active(); require(synchronized, "sync_required");
    require(expected == image.current.bytes && !next.empty() && next.size() <= 8 * mib, "compare_conflict");
    verify();
    image.current = replace(config, "fleet.json", ".fleet-registry-", &image.current, next);
    verify();
  }
  void replace_job(const std::string& id, const std::vector<uint8_t>* expected, const std::vector<uint8_t>& next) {
    active(); require(synchronized, "sync_required");
    require(uuid(id) && !next.empty() && next.size() <= 8 * mib + 8192, "invalid_input");
    const std::string name = id + ".json";
    const auto found = image.jobs.find(name);
    require(expected ? found != image.jobs.end() && found->second.bytes == *expected : found == image.jobs.end(), "compare_conflict");
    require(found != image.jobs.end() || image.jobs.size() < 10000, "snapshot_limit");
    size_t total = next.size();
    for (const auto& [other, blob] : image.jobs) if (other != name) {
      require(blob.bytes.size() <= 64 * mib - total, "snapshot_limit"); total += blob.bytes.size();
    }
    verify();
    image.jobs.insert_or_assign(name, replace(jobs, name, "." + id + ".", found == image.jobs.end() ? nullptr : &found->second, next));
    verify();
  }
  bool finish() noexcept {
    closed = true;
    bool success = true;
    if (lock_descriptor) {
      if (flock(lock_descriptor->fd(), LOCK_UN) != 0) success = false;
      if (!lock_descriptor->finish()) success = false;
      lock_descriptor.reset();
    }
    for (auto& anchor : anchors) if (!anchor.descriptor.finish()) success = false;
    if (!proc.finish()) success = false;
    return success;
  }
  void poison() noexcept { poisoned = true; }

 private:
  std::vector<Anchor> anchors;
  Descriptor proc;
  std::unique_ptr<Descriptor> lock_descriptor;
  Identity lock_identity{};
  Snapshot image;
  int config = -1, store = -1, jobs = -1;
  bool synchronized = false, poisoned = false, closed = false;

  void active() { require(!closed && !poisoned && lock_descriptor != nullptr, "session_closed"); }
  int directory(int parent, const std::string& name, bool private_directory) {
    auto fd = below(parent, name, O_RDONLY | O_DIRECTORY | O_NOATIME | O_NONBLOCK);
    const auto stat = identify(fd.fd());
    directory_type(stat, private_directory);
    const int value = fd.fd();
    anchors.push_back({parent, name, std::move(fd), stat, private_directory});
    return value;
  }
  Descriptor proc_directory(int root) {
    auto directory = below(root, "proc", O_RDONLY | O_DIRECTORY | O_NOATIME);
    struct statfs type{};
    require(fstatfs(directory.fd(), &type) == 0 && type.f_type == PROC_SUPER_MAGIC, "primitive_unavailable");
    std::array<char, 64> self{};
    const auto pid = std::to_string(getpid());
    const auto size = readlinkat(directory.fd(), "self", self.data(), self.size());
    require(size == static_cast<ssize_t>(pid.size()) && std::memcmp(self.data(), pid.data(), pid.size()) == 0, "primitive_unavailable");
    auto process = below(directory.fd(), pid, O_RDONLY | O_DIRECTORY | O_NOATIME);
    return below(process.fd(), "fd", O_RDONLY | O_DIRECTORY | O_NOATIME);
  }
  Descriptor reopen(int pinned, const Identity& expected) {
    const auto name = std::to_string(pinned);
    const int fd = openat(proc.fd(), name.c_str(), O_RDONLY | O_NONBLOCK | O_NOATIME | O_CLOEXEC);
    require(fd >= 0, "primitive_unavailable");
    Descriptor result(fd);
    require(same_file(expected, identify(fd)) && same_file(expected, identify(pinned)), "store_changed");
    return result;
  }
  Blob read(int parent, const std::string& name, size_t maximum) {
    auto pinned = below(parent, name, O_PATH);
    const auto expected = identify(pinned.fd());
    file_type(expected, maximum);
    auto fd = reopen(pinned.fd(), expected);
    std::vector<uint8_t> data(static_cast<size_t>(expected.size));
    size_t offset = 0;
    for (unsigned interruptions = 0; offset < data.size();) {
      const auto count = pread(fd.fd(), data.data() + offset, data.size() - offset, static_cast<off_t>(offset));
      if (count < 0 && errno == EINTR && ++interruptions <= 8) continue;
      require(count > 0 && static_cast<size_t>(count) <= data.size() - offset, "read_failed");
      offset += static_cast<size_t>(count);
    }
    uint8_t extra{};
    require(pread(fd.fd(), &extra, 1, static_cast<off_t>(offset)) == 0 && same_file(expected, identify(fd.fd()))
      && same_file(expected, identify(pinned.fd())), "store_changed");
    auto named = below(parent, name, O_PATH);
    require(same_file(expected, identify(named.fd())), "store_changed");
    return {expected, std::move(data)};
  }
  std::vector<std::string> names(int fd, size_t maximum) {
    auto opened = below(fd, ".", O_RDONLY | O_DIRECTORY | O_NOATIME);
    const int duplicate = dup(opened.fd());
    require(duplicate >= 0, "directory_failed");
    DIR* stream = fdopendir(duplicate);
    if (!stream) { close(duplicate); throw Failure{"directory_failed"}; }
    std::vector<std::string> result;
    size_t bytes = 0;
    try {
      for (;;) {
        errno = 0;
        const auto* entry = readdir(stream);
        if (!entry) { require(errno == 0, "directory_failed"); break; }
        const std::string name(entry->d_name);
        if (name == "." || name == "..") continue;
        require(result.size() < maximum && name.size() <= mib - bytes, "snapshot_limit");
        result.push_back(name); bytes += name.size();
      }
    } catch (...) { closedir(stream); throw; }
    require(closedir(stream) == 0, "close_failed");
    std::sort(result.begin(), result.end());
    require(std::adjacent_find(result.begin(), result.end()) == result.end(), "store_changed");
    return result;
  }
  Snapshot capture() {
    require(names(store, 128) == std::vector<std::string>({"bootstrap.json", "host.lock", "jobs"}), "unsafe_store");
    Snapshot result{read(config, "fleet.json", 8 * mib), read(store, "bootstrap.json", 24 * mib), {}};
    size_t total = 0;
    for (const auto& name : names(jobs, 10000)) {
      require(name.size() == 41 && name.substr(36) == ".json" && uuid(name.substr(0, 36)), "unsafe_store");
      auto blob = read(jobs, name, std::min(8 * mib + 8192, 64 * mib - total));
      total += blob.bytes.size(); result.jobs.emplace(name, std::move(blob));
    }
    const auto config_names = names(config, 4096);
    require(std::find(config_names.begin(), config_names.end(), "fleet.json") != config_names.end(), "layout_unavailable");
    for (const auto& name : config_names) require(name.rfind(".fleet-registry-", 0) != 0, "unsafe_store");
    return result;
  }
  void verify() {
    for (const auto& anchor : anchors) {
      auto named = anchor.parent < 0 ? Descriptor(open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC | O_NOATIME))
        : below(anchor.parent, anchor.name, O_RDONLY | O_DIRECTORY | O_NOATIME);
      require(same_node(anchor.identity, identify(named.fd())) && same_node(anchor.identity, identify(anchor.descriptor.fd())), "store_changed");
      directory_type(identify(named.fd()), anchor.private_directory);
    }
    auto named_lock = below(store, "host.lock", O_PATH);
    require(same_file(lock_identity, identify(named_lock.fd())) && same_file(lock_identity, identify(lock_descriptor->fd())), "store_changed");
    const auto current = capture();
    const auto equal = [](const Blob& a, const Blob& b) { return same_file(a.identity, b.identity) && a.bytes == b.bytes; };
    require(equal(image.current, current.current) && equal(image.bootstrap, current.bootstrap) && image.jobs.size() == current.jobs.size(), "store_changed");
    for (const auto& [name, blob] : image.jobs) {
      const auto found = current.jobs.find(name);
      require(found != current.jobs.end() && equal(blob, found->second), "store_changed");
    }
  }
  void sync_file(int parent, const std::string& name, const Identity& expected, const std::vector<uint8_t>& bytes) {
    auto pinned = below(parent, name, O_PATH);
    require(same_file(expected, identify(pinned.fd())), "store_changed");
    auto fd = reopen(pinned.fd(), expected);
    require(fsync(fd.fd()) == 0, "sync_failed");
    const auto after = read(parent, name, bytes.size());
    require(same_file(expected, after.identity) && after.bytes == bytes, "store_changed");
  }
  std::string temporary(const std::string& prefix) {
    std::array<unsigned char, 16> data{};
    require(getrandom(data.data(), data.size(), 0) == static_cast<ssize_t>(data.size()), "random_failed");
    data[6] = (data[6] & 0x0f) | 0x40; data[8] = (data[8] & 0x3f) | 0x80;
    const std::string hex = "0123456789abcdef";
    std::string result = prefix;
    for (size_t index = 0; index < data.size(); ++index) {
      if (index == 4 || index == 6 || index == 8 || index == 10) result += '-';
      result += hex[data[index] >> 4]; result += hex[data[index] & 0x0f];
    }
    return result + ".tmp";
  }
  Blob replace(int parent, const std::string& name, const std::string& prefix, const Blob* expected, const std::vector<uint8_t>& bytes) {
    const auto temp = temporary(prefix);
    auto output = below(parent, temp, O_WRONLY | O_CREAT | O_EXCL | O_NONBLOCK, 0600);
    const auto created = identify(output.fd());
    file_type(created, 0);
    size_t offset = 0;
    for (unsigned interruptions = 0; offset < bytes.size();) {
      const auto count = write(output.fd(), bytes.data() + offset, bytes.size() - offset);
      if (count < 0 && errno == EINTR && ++interruptions <= 8) continue;
      require(count > 0 && static_cast<size_t>(count) <= bytes.size() - offset, "write_failed");
      offset += static_cast<size_t>(count);
    }
    require(fsync(output.fd()) == 0, "sync_failed");
    const auto written = read(parent, temp, bytes.size());
    require(same_node(created, written.identity) && written.bytes == bytes, "store_changed");
    if (expected) {
      const auto current = read(parent, name, expected->bytes.size());
      require(same_file(expected->identity, current.identity) && expected->bytes == current.bytes, "compare_conflict");
    } else {
      struct stat present{};
      require(fstatat(parent, name.c_str(), &present, AT_SYMLINK_NOFOLLOW) != 0 && errno == ENOENT, "compare_conflict");
    }
    require(syscall(SYS_renameat2, parent, temp.c_str(), parent, name.c_str(), expected ? 0 : RENAME_NOREPLACE) == 0, "publish_failed");
    require(fsync(parent) == 0, "sync_failed");
    const auto committed = read(parent, name, bytes.size());
    require(same_node(written.identity, committed.identity) && committed.bytes == bytes, "store_changed");
    require(output.finish(), "close_failed");
    return committed;
  }
};

void checked(napi_status status) { require(status == napi_ok, "invalid_input"); }
napi_value object(napi_env env) { napi_value value; checked(napi_create_object(env, &value)); return value; }
napi_value text(napi_env env, const std::string& value) { napi_value result; checked(napi_create_string_utf8(env, value.data(), value.size(), &result)); return result; }
void property(napi_env env, napi_value base, const char* name, napi_value value) { checked(napi_set_named_property(env, base, name, value)); }
napi_value bytes(napi_env env, const std::vector<uint8_t>& value) { napi_value result; checked(napi_create_buffer_copy(env, value.size(), value.empty() ? nullptr : value.data(), nullptr, &result)); return result; }
std::vector<uint8_t> input_bytes(napi_env env, napi_value value, size_t maximum) {
  bool is_buffer = false, is_arraybuffer = false, detached = false;
  checked(napi_is_buffer(env, value, &is_buffer)); require(is_buffer, "invalid_input");
  napi_typedarray_type kind; size_t length, offset; void* raw; napi_value backing;
  checked(napi_get_typedarray_info(env, value, &kind, &length, &raw, &backing, &offset));
  checked(napi_is_arraybuffer(env, backing, &is_arraybuffer)); require(is_arraybuffer, "invalid_input");
  checked(napi_is_detached_arraybuffer(env, backing, &detached));
  require(!detached && kind == napi_uint8_array && length <= maximum, "invalid_input");
  const auto* data = static_cast<uint8_t*>(raw);
  return length == 0 ? std::vector<uint8_t>{} : std::vector<uint8_t>(data, data + length);
}
std::string input_id(napi_env env, napi_value value) {
  size_t size = 0; checked(napi_get_value_string_utf8(env, value, nullptr, 0, &size)); require(size == 36, "invalid_input");
  std::array<char, 37> text{}; checked(napi_get_value_string_utf8(env, value, text.data(), text.size(), &size));
  std::string result(text.data(), size); require(uuid(result), "invalid_input"); return result;
}
napi_value empty(napi_env env) { napi_value value; checked(napi_get_undefined(env, &value)); return value; }
napi_value failure(napi_env env, const char* reason) { napi_throw_error(env, reason, "Fleet store owner unavailable"); return nullptr; }
Store* receiver(napi_env env, napi_callback_info info, size_t expected, napi_value* args) {
  size_t count = expected + 1; napi_value self;
  checked(napi_get_cb_info(env, info, &count, args, &self, nullptr)); require(count == expected, "invalid_input");
  Store* store = nullptr; checked(napi_unwrap(env, self, reinterpret_cast<void**>(&store))); require(store != nullptr, "invalid_input"); return store;
}
template<typename Work> napi_value boundary(napi_env env, Work work) {
  Store* store = nullptr;
  try { return work(store); }
  catch (const Failure& error) { if (store) store->poison(); return failure(env, error.reason); }
  catch (...) { if (store) store->poison(); return failure(env, "operation_failed"); }
}
napi_value snapshot(napi_env env, napi_callback_info info) {
  return boundary(env, [&](Store*& store) {
    napi_value args[1]; store = receiver(env, info, 0, args); const auto& image = store->snapshot();
    auto result = object(env); napi_value jobs; checked(napi_create_array(env, &jobs)); uint32_t index = 0;
    for (const auto& [name, blob] : image.jobs) {
      auto job = object(env); property(env, job, "operationId", text(env, name.substr(0, 36))); property(env, job, "bytes", bytes(env, blob.bytes));
      checked(napi_set_element(env, jobs, index++, job));
    }
    property(env, result, "current", bytes(env, image.current.bytes)); property(env, result, "bootstrap", bytes(env, image.bootstrap.bytes)); property(env, result, "jobs", jobs);
    return result;
  });
}
napi_value synchronize(napi_env env, napi_callback_info info) {
  return boundary(env, [&](Store*& store) { napi_value args[1]; store = receiver(env, info, 0, args); store->synchronize(); return empty(env); });
}
napi_value replace_registry(napi_env env, napi_callback_info info) {
  return boundary(env, [&](Store*& store) { napi_value args[3]; store = receiver(env, info, 2, args);
    store->replace_registry(input_bytes(env, args[0], 8 * mib), input_bytes(env, args[1], 8 * mib)); return empty(env); });
}
napi_value replace_job(napi_env env, napi_callback_info info) {
  return boundary(env, [&](Store*& store) { napi_value args[4]; store = receiver(env, info, 3, args);
    napi_valuetype type; checked(napi_typeof(env, args[1], &type));
    auto expected = type == napi_null ? std::vector<uint8_t>{} : input_bytes(env, args[1], 8 * mib + 8192);
    store->replace_job(input_id(env, args[0]), type == napi_null ? nullptr : &expected, input_bytes(env, args[2], 8 * mib + 8192)); return empty(env); });
}
napi_value finish(napi_env env, napi_callback_info info) {
  return boundary(env, [&](Store*& store) { napi_value args[1]; store = receiver(env, info, 0, args); require(store->finish(), "close_failed"); return empty(env); });
}
void finalize(napi_env, void* value, void*) { delete static_cast<Store*>(value); }
napi_value open_store(napi_env env, napi_callback_info info) {
  try {
    size_t count = 1; napi_value arg; checked(napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr)); require(count == 0, "invalid_input");
    auto store = std::make_unique<Store>(); auto result = object(env);
    const napi_property_descriptor methods[] = {
      {"snapshot", nullptr, snapshot, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"synchronize", nullptr, synchronize, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceRegistry", nullptr, replace_registry, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"replaceJob", nullptr, replace_job, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"close", nullptr, finish, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    checked(napi_define_properties(env, result, 5, methods)); checked(napi_wrap(env, result, store.get(), finalize, nullptr, nullptr)); store.release(); return result;
  } catch (const Failure& error) { return failure(env, error.reason); }
  catch (...) { return failure(env, "operation_failed"); }
}
napi_value initialize(napi_env env, napi_value exports) {
  const napi_property_descriptor method = {"open", nullptr, open_store, nullptr, nullptr, nullptr, napi_default, nullptr};
  if (napi_define_properties(env, exports, 1, &method) != napi_ok) return failure(env, "operation_failed");
  return exports;
}
}
NAPI_MODULE(NODE_GYP_MODULE_NAME, initialize)
