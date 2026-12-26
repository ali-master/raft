#!/usr/bin/env node
import process from "node:process";
import { run, Observatory } from "./index.js";
void Promise.resolve()
  .then(() => run(new Observatory(process.env.RAFT_URL), process.argv.slice(2)))
  .then((result) => console.log(JSON.stringify(result, null, 2)))
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
