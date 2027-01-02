import { contextBridge } from "electron";

// Static values only. The benchmark has no inbound channel or host action.
contextBridge.exposeInMainWorld("sineSample", {
  sandboxed: process.sandboxed === true,
  isolated: process.contextIsolated,
});
