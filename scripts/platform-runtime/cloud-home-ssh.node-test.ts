import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudHomeSshArguments } from "./cloud-home-ssh.ts";

const configuration = "/tmp/owned-fixture/ssh.config", hostname = "lima-momo-fleet-preflight";
const expected = ["-F", configuration, "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ControlPersist=no", "-o", "BatchMode=yes"];

test("fixture exec, bootstrap, browser, forward and copies cannot use the VM master's socket", () => {
  const transport = cloudHomeSshArguments(configuration, hostname);
  assert.deepEqual(transport.command("fixed command"), [...expected, "-o", "ClearAllForwardings=yes", hostname, "fixed command"]);
  assert.deepEqual(transport.copy(["/local/stage.tar", `${hostname}:/remote/stage.tar`]), [...expected, "-o", "ClearAllForwardings=yes", "/local/stage.tar", `${hostname}:/remote/stage.tar`]);
  assert.deepEqual(transport.forward("-R", ["127.0.0.1:10000:127.0.0.1:10000"], "fixed anchor"), [...expected, "-o", "ExitOnForwardFailure=yes", "-R", "127.0.0.1:10000:127.0.0.1:10000", hostname, "fixed anchor"]);
  assert.deepEqual(transport.forward("-L", ["127.0.0.1:10000:127.0.0.1:10001"], "fixed runtime").slice(0, expected.length), expected);
});
