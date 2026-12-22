import { homedir } from "node:os";
import path from "node:path";

export function officeDataDirectory(home = homedir()): string {
  return path.join(home, "Library", "Application Support", "Codex Task Deck Remote");
}
