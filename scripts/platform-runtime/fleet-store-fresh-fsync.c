#define _GNU_SOURCE
#include <dlfcn.h>
#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <sys/stat.h>
#include <unistd.h>

static void pause_at(const char* message) {
  size_t sent = 0;
  size_t size = __builtin_strlen(message);
  while (sent < size) {
    ssize_t count = write(3, message + sent, size - sent);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) _exit(90);
    sent += (size_t)count;
  }
  char response[2];
  size_t received = 0;
  while (received < sizeof(response)) {
    ssize_t count = read(4, response + received, sizeof(response) - received);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) _exit(91);
    received += (size_t)count;
  }
  if (response[0] != '+' || response[1] != '\n') _exit(92);
}

static void sync_boundary(const char* side, struct stat st) {
  char message[128];
  int size = snprintf(message, sizeof(message), "sync-%s %ju %ju\n", side, (uintmax_t)st.st_dev, (uintmax_t)st.st_ino);
  if (size < 0 || (size_t)size >= sizeof(message)) _exit(93);
  pause_at(message);
}

int fsync(int fd) {
  int (*real_sync)(int) = dlsym(RTLD_NEXT, "fsync");
  struct stat state;
  if (real_sync == NULL || fstat(fd, &state) != 0) _exit(94);
  sync_boundary("before", state);
  const int result = real_sync(fd);
  if (result == 0) sync_boundary("after", state);
  return result;
}

void fixture_readback(const char* phase) {
  char message[64];
  int size = snprintf(message, sizeof(message), "readback %s\n", phase);
  if (size < 0 || (size_t)size >= sizeof(message)) _exit(95);
  pause_at(message);
}
