import { openBridgeSocket } from "./remote/bridgeSocket.js";
import { runBridge } from "./remote/RemoteBridge.js";
import { defaultServerCommand, LauncherError, RemoteLauncher, remotePaths } from "./remote/RemoteLauncher.js";

const USAGE = "Usage: zli-remote status | start | stop | connect";

async function main(argv: readonly string[]): Promise<number> {
  const verb = argv[0];
  const override = process.env.ZLI_REMOTE_SERVER_ENTRY;
  const server = override ? { path: override, args: [] } : defaultServerCommand();
  const launcher = new RemoteLauncher(remotePaths(), { serverEntry: server.path, serverArgs: server.args });
  const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
  try {
    switch (verb) {
      case "status":
        print(await launcher.status());
        return 0;
      case "start":
        print(await launcher.start());
        return 0;
      case "stop":
        print(await launcher.stop());
        return 0;
      case "connect": {
        process.stdin.setEncoding("utf8");
        const code = await runBridge({
          state: await launcher.running(),
          io: {
            onInput: (listener) => process.stdin.on("data", listener),
            onInputEnd: (listener) => {
              process.stdin.once("end", listener);
              process.stdin.once("close", listener);
            },
            write: (line) => process.stdout.write(line),
          },
          openSocket: openBridgeSocket,
        });
        process.stdin.destroy();
        return code;
      }
      default:
        process.stderr.write(`${USAGE}\n`);
        return 2;
    }
  } catch (error) {
    if (!(error instanceof LauncherError)) throw error;
    process.stderr.write(`${error.message}\n`);
    return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    // stdout may still hold the last frames; exit once it drains.
    process.stdout.write("", () => process.exit(code));
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  },
);
