import { HOST_ROLE_ARG } from "./remote/hostBundle.js";

// zli-host.js: the one file ZLI installs on a remote host. Its first argument picks the part to run, and each part
// is imported only when picked, so the others never start. Each entry module runs itself when argv[1] is this file.
const role = process.argv[2];
if (role === HOST_ROLE_ARG.runtime) {
  process.argv.splice(2, 1);
  await import("./main.js");
} else if (role === HOST_ROLE_ARG.daemon) {
  process.argv.splice(2, 1);
  await import("./daemon-entry.js");
} else {
  await import("./remote-entry.js");
}
