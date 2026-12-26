#!/usr/bin/env node
import process from "node:process";
import { createApp } from "./index.js";
try {
  if (process.argv.length !== 3)
    throw new Error("Usage: create-raft-app DIRECTORY");
  const path = createApp(process.argv[2]);
  console.log("Created", path, "— run bun start there");
} catch (error) {
  console.error(error instanceof Error ? error.message : "Creation failed");
  process.exitCode = 1;
}
