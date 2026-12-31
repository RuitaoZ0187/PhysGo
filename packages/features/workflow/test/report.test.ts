import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

test("final data and selective regeneration in the optional computation example", () => {
	const guide = readFileSync(new URL("../skills/computation/REPORT.md", import.meta.url), "utf8");
	const source = guide.split("\x60\x60\x60python\n")[1]?.split("\x60\x60\x60")[0];
	assert.ok(source);
	execFileSync("python3", [
		"-I",
		"-B",
		"-c",
		source +
			`
prod = [("run:1","production","0.0000431"),("fig:2","visual","0.92")]
saved = prod.copy()
first = snapshot(prod, ".001", "relative, K/K")
later = snapshot(prod + [("test:4","diagnostic","0.001000001")], ".001", "relative, K/K")
assert prod == saved
assert first["production"] == later["production"]
assert later["production"]["upper"] == Decimal(".00005")
assert later["diagnostic"]["exceeds"] == ["test:4"]
assert len(later["rows"]) == 3
normalization = snapshot([("norm","production","7.204e-10")], "1e-8","unit norm")
assert normalization["production"]["upper"] == Decimal("8e-10")
assert snapshot([("x","production",None)],0,"err")["production"]["missing"] == ["x"]
assert snapshot([("x","production",0)],0,"err")["production"]["upper"] == 0
for invalid in ["NaN","-1","Infinity"]:
    try:
        snapshot([("x","production",invalid)], 1,"err")
    except ValueError:
        continue
    assert False
assert affected([]) == []
assert affected([], missing=["plot"]) == ["plot","report"]
assert affected(["wording"]) == affected(["criterion"]) == ["report"]
assert affected(["control"]) == ["table","plot","report"]
for change in ["source","build","parameters"]:
    assert affected([change]) == affected([],clean=True) == ["solve","table","plot","report"]
`,
	]);
});
