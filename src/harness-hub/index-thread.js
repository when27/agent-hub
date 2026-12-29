// The thread that reads indexes for index-routes.js. A map takes seconds, and the window has to answer the hub meanwhile.
import { parentPort, workerData } from "node:worker_threads";
import { listIndexes, readIndexMap } from "./index-files.js";

const { stateDir, id } = workerData;
parentPort.postMessage(id === undefined ? await listIndexes(stateDir) : await readIndexMap(stateDir, id));
