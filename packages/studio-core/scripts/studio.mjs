// Runs the Studio command line of studio-cli.mjs.
import { main } from "./studio-cli.mjs";

// The reader may stop early, as `head` does.
process.stdout.on("error", (error) => { if (error.code !== "EPIPE") throw error; });
process.exitCode = await main(process.argv.slice(2), { out: (text) => process.stdout.write(text), err: (text) => process.stderr.write(text) });
