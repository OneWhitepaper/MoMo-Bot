#include <unistd.h>
#include <cstring>
#include <array>

int main(int argc, char**) {
  if (argc != 1 || geteuid() != 0 || getegid() != 0 || getppid() != 1) return 78;
  std::array<char, 256> executable{};
  const auto count = readlink("/proc/self/exe", executable.data(), executable.size());
  constexpr const char* expected = "/opt/openmausbot/fleet/server/native/fleet-systemd/linux-arm64-gnu/fleet-systemd-launch";
  if (count != static_cast<ssize_t>(std::strlen(expected)) || std::memcmp(executable.data(), expected, count) != 0) return 78;
  char node[] = "/usr/local/bin/node";
  char parent[] = "/opt/openmausbot/fleet/server/fleet-systemd/parent.ts";
  char language[] = "LANG=C";
  char* arguments[] = {node, parent, nullptr};
  char* environment[] = {language, nullptr};
  execve(node, arguments, environment);
  return 78;
}
