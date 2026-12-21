"""Render additional files beside a disposable standalone Approach A config."""
from pathlib import Path
import sys
import tomllib


def render(path):
    parent = path.parent
    text = path.read_text()
    conf = tomllib.loads(text)
    if (conf.get("name") != "lat1221direct" or conf.get("main") != "index-a-lean.js"
            or conf.get("workers_dev") is not True or "routes" in conf or "route" in conf
            or conf.get("placement") != {"region": "azure:eastus"}
            or len(conf.get("hyperdrive", [])) != 1
            or conf["hyperdrive"][0].get("binding") != "HYPERDRIVE"):
        raise ValueError("expected disposable standalone East US lean config")
    start = text.index("[[hyperdrive]]")
    end = text.index("[limits]", start)
    direct = text[:start] + text[end:]
    if tomllib.loads(direct) != {k: v for k, v in conf.items() if k != "hyperdrive"}:
        raise ValueError("unexpected binding layout")
    bridge = (parent / "mysql-lean-bridge.js").read_text()
    start = bridge.index("const openLean =")
    end = bridge.index("let ENV_FOR_CONNECT", start)
    bridge = (bridge[:start] + Path(__file__).with_name("direct.mjs").read_text()
              + "\nconst openLean = (env) => () => openDirect(env, LeanMysql, connect);\n" + bridge[end:])
    entry = (parent / conf["main"]).read_text()
    if entry.count("'./mysql-lean-bridge.js'") != 1 or "LeanMysql.connect(" in bridge:
        raise ValueError("unexpected lean bridge layout")
    entry = entry.replace("'./mysql-lean-bridge.js'", "'./lat1221-bridge.mjs'")
    direct = direct.replace('main = "index-a-lean.js"', 'main = "lat1221-entry.mjs"', 1)
    if tomllib.loads(direct)["main"] != "lat1221-entry.mjs":
        raise ValueError("unexpected entry layout")
    for name, data in [("lat1221-bridge.mjs", bridge), ("lat1221-entry.mjs", entry),
                       ("lat1221.toml", direct)]:
        with (parent / name).open("x") as f:
            f.write(data)


if __name__ == "__main__":
    render(Path(sys.argv[1]))
