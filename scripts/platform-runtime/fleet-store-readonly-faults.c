#define _GNU_SOURCE
#define _LARGEFILE64_SOURCE
#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <linux/magic.h>
#include <unistd.h>

static int (*next_fstat)(int, struct stat *);
static ssize_t (*next_read)(int, void *, size_t);
static int (*next_openat)(int, const char *, int, ...);
static int (*next_openat64)(int, const char *, int, ...);
static struct { unsigned long long dev, ino; } open_targets[4];
static size_t open_target_count;
static unsigned long long target_dev, target_ino;
static unsigned int ordinal = 1;
static _Atomic unsigned int matches;
static const char *category, *mode;

static const char *parse_number(const char *text, unsigned long long *value) {
  if (*text < '0' || *text > '9') _exit(125);
  char *end;
  errno = 0;
  *value = strtoull(text, &end, 10);
  if (errno) _exit(125);
  return end;
}

static void configure_open_trace(const char *targets) {
  next_openat = dlsym(RTLD_NEXT, "openat");
  next_openat64 = dlsym(RTLD_NEXT, "openat64");
  if (!next_openat || !next_openat64) _exit(125);
  for (;;) {
    if (open_target_count == sizeof(open_targets) / sizeof(open_targets[0])) _exit(125);
    targets = parse_number(targets, &open_targets[open_target_count].dev);
    if (*targets != ':') _exit(125);
    targets = parse_number(targets + 1, &open_targets[open_target_count].ino);
    open_target_count++;
    if (!*targets) break;
    if (*targets++ != ',') _exit(125);
  }
  static const char ready[] = "{\"fleetFixture\":\"procfd-open-ready\"}\n";
  if (write(3, ready, sizeof(ready) - 1) != (ssize_t)(sizeof(ready) - 1)) _exit(125);
}

__attribute__((constructor)) static void configure(void) {
  next_fstat = dlsym(RTLD_NEXT, "fstat");
  next_read = dlsym(RTLD_NEXT, "read");
  if (!next_fstat || !next_read) _exit(125);
  const char *targets = getenv("FLEET_FIXTURE_OPEN_TARGETS");
  if (targets) { configure_open_trace(targets); return; }
  category = getenv("FLEET_FIXTURE_CATEGORY");
  mode = getenv("FLEET_FIXTURE_MODE");
  const char *dev = getenv("FLEET_FIXTURE_DEV"), *ino = getenv("FLEET_FIXTURE_INO");
  const char *number = getenv("FLEET_FIXTURE_ORDINAL");
  if (dev) target_dev = strtoull(dev, NULL, 10);
  if (ino) target_ino = strtoull(ino, NULL, 10);
  if (number) ordinal = (unsigned int)strtoul(number, NULL, 10);
  if (!category || !mode || !dev || !ino || !ordinal) _exit(125);
}

static int selected(int fd, const char *operation) {
  struct stat state;
  if (!category || strcmp(category, operation) || next_fstat(fd, &state) || (unsigned long long)state.st_dev != target_dev || (unsigned long long)state.st_ino != target_ino) return 0;
  unsigned int count = atomic_fetch_add(&matches, 1) + 1;
  if (count != ordinal) return 0;
  char message[256];
  int length = snprintf(message, sizeof(message), "{\"fleetFixture\":\"boundary\",\"category\":\"%s\",\"mode\":\"%s\",\"ordinal\":%u,\"dev\":\"%llu\",\"ino\":\"%llu\"}\n", operation, mode, count, target_dev, target_ino);
  if (length <= 0 || (size_t)length >= sizeof(message) || write(3, message, (size_t)length) != length) _exit(125);
  if (!strcmp(mode, "barrier")) {
    char release;
    ssize_t count;
    do { count = next_read(4, &release, 1); } while (count < 0 && errno == EINTR);
    if (count != 1 || release != '1') _exit(125);
  }
  return 1;
}

static void observe_open(int directory, const char *path, int flags) {
  if (!open_target_count || (flags & O_PATH) || directory < 0 || !path) return;
  for (const char *p = path; *p; p++) if (*p < '0' || *p > '9') return;
  if (!*path) return;
  const int saved = errno;
  struct statfs filesystem;
  if (fstatfs(directory, &filesystem) == 0 && filesystem.f_type == PROC_SUPER_MAGIC) {
    struct stat target;
    if (fstatat(directory, path, &target, 0) != 0) _exit(125);
    for (size_t i = 0; i < open_target_count; i++) {
      if ((unsigned long long)target.st_dev != open_targets[i].dev || (unsigned long long)target.st_ino != open_targets[i].ino) continue;
      char message[192];
      const int length = snprintf(message, sizeof(message), "{\"fleetFixture\":\"procfd-open\",\"dev\":\"%llu\",\"ino\":\"%llu\"}\n", open_targets[i].dev, open_targets[i].ino);
      if (length <= 0 || (size_t)length >= sizeof(message) || write(3, message, (size_t)length) != length) _exit(125);
      break;
    }
  }
  errno = saved;
}

static int call_openat(int (*call)(int, const char *, int, ...), const char *symbol, int directory, const char *path, int flags, va_list args) {
  const int saved = errno;
  if (!call) call = dlsym(RTLD_NEXT, symbol);
  if (!call) { errno = ENOSYS; return -1; }
  errno = saved;
  observe_open(directory, path, flags);
  if ((flags & O_CREAT) || (flags & O_TMPFILE) == O_TMPFILE) return call(directory, path, flags, va_arg(args, mode_t));
  return call(directory, path, flags);
}

int openat(int directory, const char *path, int flags, ...) {
  va_list args;
  va_start(args, flags);
  int result = call_openat(next_openat, "openat", directory, path, flags, args);
  va_end(args);
  return result;
}

int openat64(int directory, const char *path, int flags, ...) {
  va_list args;
  va_start(args, flags);
  int result = call_openat(next_openat64, "openat64", directory, path, flags, args);
  va_end(args);
  return result;
}

int fstat(int fd, struct stat *state) {
  if (selected(fd, "stat") && !strcmp(mode, "eio")) { errno = EIO; return -1; }
  return next_fstat(fd, state);
}

int fstat64(int fd, struct stat64 *state) {
  int (*call)(int, struct stat64 *) = dlsym(RTLD_NEXT, "fstat64");
  if (!call) { errno = ENOSYS; return -1; }
  if (selected(fd, "stat") && !strcmp(mode, "eio")) { errno = EIO; return -1; }
  return call(fd, state);
}

ssize_t read(int fd, void *bytes, size_t count) {
  if (selected(fd, "read")) {
    if (!strcmp(mode, "eio")) { errno = EIO; return -1; }
    if (!strcmp(mode, "eintr")) { errno = EINTR; return -1; }
    if (!strcmp(mode, "short") && count > 1) count = 1;
  }
  return next_read(fd, bytes, count);
}

ssize_t pread(int fd, void *bytes, size_t count, off_t offset) {
  ssize_t (*call)(int, void *, size_t, off_t) = dlsym(RTLD_NEXT, "pread");
  if (!call) { errno = ENOSYS; return -1; }
  if (selected(fd, "read")) {
    if (!strcmp(mode, "eio")) { errno = EIO; return -1; }
    if (!strcmp(mode, "eintr")) { errno = EINTR; return -1; }
    if (!strcmp(mode, "short") && count > 1) count = 1;
  }
  return call(fd, bytes, count, offset);
}

ssize_t pread64(int fd, void *bytes, size_t count, off64_t offset) {
  ssize_t (*call)(int, void *, size_t, off64_t) = dlsym(RTLD_NEXT, "pread64");
  if (!call) { errno = ENOSYS; return -1; }
  if (selected(fd, "read")) {
    if (!strcmp(mode, "eio")) { errno = EIO; return -1; }
    if (!strcmp(mode, "eintr")) { errno = EINTR; return -1; }
    if (!strcmp(mode, "short") && count > 1) count = 1;
  }
  return call(fd, bytes, count, offset);
}

struct dirent *readdir(DIR *directory) {
  struct dirent *(*call)(DIR *) = dlsym(RTLD_NEXT, "readdir");
  if (!call) { errno = ENOSYS; return NULL; }
  if (selected(dirfd(directory), "enumeration") && !strcmp(mode, "eio")) { errno = EIO; return NULL; }
  return call(directory);
}

struct dirent64 *readdir64(DIR *directory) {
  struct dirent64 *(*call)(DIR *) = dlsym(RTLD_NEXT, "readdir64");
  if (!call) { errno = ENOSYS; return NULL; }
  if (selected(dirfd(directory), "enumeration") && !strcmp(mode, "eio")) { errno = EIO; return NULL; }
  return call(directory);
}

int close(int fd) {
  int (*call)(int) = dlsym(RTLD_NEXT, "close");
  if (!call) { errno = ENOSYS; return -1; }
  int fail = selected(fd, "close") && !strcmp(mode, "eio");
  int result = call(fd);
  if (fail && result == 0) { errno = EIO; return -1; }
  return result;
}

int closedir(DIR *directory) {
  int (*call)(DIR *) = dlsym(RTLD_NEXT, "closedir");
  if (!call) { errno = ENOSYS; return -1; }
  int fail = selected(dirfd(directory), "close") && !strcmp(mode, "eio");
  int result = call(directory);
  if (fail && result == 0) { errno = EIO; return -1; }
  return result;
}

int flock(int fd, int operation) {
  int (*call)(int, int) = dlsym(RTLD_NEXT, "flock");
  if (!call) { errno = ENOSYS; return -1; }
  if ((operation & LOCK_EX) && selected(fd, "lock") && !strcmp(mode, "busy")) { errno = EWOULDBLOCK; return -1; }
  return call(fd, operation);
}
