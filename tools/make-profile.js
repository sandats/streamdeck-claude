// プラグイン同梱の「Claude」プロファイル（Stream Deck Neo 用）を生成する
// 出力: com.sandats.claude-code.sdPlugin/profiles/Claude.streamDeckProfile
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");

const PLUGIN_DIR = path.join(__dirname, "..", "com.sandats.claude-code.sdPlugin");
const pluginManifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, "manifest.json"), "utf8"));
const OUT = path.join(PLUGIN_DIR, "profiles", "Claude.streamDeckProfile");

// Neo: 4 列 x 2 行、キーは "列,行"
const LAYOUT = {
  "0,0": "info",
  "1,0": "model",
  "2,0": "cost",
  "3,0": "cache",
  "0,1": "yes",
  "1,1": "context",
  "3,1": "no",
};

const action = (kind) => {
  const def = pluginManifest.Actions.find((a) => a.UUID.endsWith(`.${kind}`));
  return {
    ActionID: randomUUID(),
    LinkedTitle: true,
    Name: def.Name,
    Plugin: { Name: pluginManifest.Name, UUID: pluginManifest.UUID, Version: pluginManifest.Version },
    Resources: null,
    Settings: {},
    State: 0,
    States: [{}],
    UUID: def.UUID,
  };
};

const profileId = randomUUID().toUpperCase();
const mainPage = randomUUID();
const defaultPage = randomUUID();

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sdprofile-"));
const root = path.join(tmp, `${profileId}.sdProfile`);
const writeJson = (p, obj) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(obj)); };

writeJson(path.join(root, "manifest.json"), {
  Device: { Model: "20GBJ9901", UUID: "" },
  Name: "Claude",
  Pages: { Current: mainPage, Default: defaultPage, Pages: [mainPage] },
  Version: "3.0",
});
writeJson(path.join(root, "Profiles", mainPage.toUpperCase(), "manifest.json"), {
  Controllers: [
    { Actions: Object.fromEntries(Object.entries(LAYOUT).map(([pos, kind]) => [pos, action(kind)])), Type: "Keypad" },
    { Actions: null, Type: "Neo" },
  ],
  Icon: "",
  Name: "",
});
writeJson(path.join(root, "Profiles", defaultPage.toUpperCase(), "manifest.json"), {
  Controllers: [{ Actions: null, Type: "Keypad" }, { Actions: null, Type: "Neo" }],
  Icon: "",
  Name: "",
});

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.rmSync(OUT, { force: true });
execFileSync("zip", ["-qr", OUT, `${profileId}.sdProfile`], { cwd: tmp });
fs.rmSync(tmp, { recursive: true, force: true });
console.log("profile written to", OUT);
