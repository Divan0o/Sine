// These names belong to the daemon. Generic file operations, merge plans
// and Seatbelt share this minimum set; only explicit flows access each file.
export const managedDocuments = Object.freeze([
  "soul.md",
  "memory.md",
  "experience.md",
  "runlog.md",
]);
// Only static, repository-owned names enter the Seatbelt regex.
export const documentPattern = managedDocuments
  .map((name) => name.replaceAll(".", "\\."))
  .join("|");

export { mentionsProtected } from "../../../../divano/macos/native/botShared.mjs";
