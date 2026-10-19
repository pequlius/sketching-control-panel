// Tests for guard-cd.js. Run: node --test control/scripts/guard-cd.test.js
const test = require("node:test");
const assert = require("node:assert");
const { check } = require("./guard-cd");

const root = "C:\\proj\\Södertörn dir";
const bash = (command, cwd = root) => check({ command, tool: "Bash", cwd, root });
const ps   = (command, cwd = root) => check({ command, tool: "PowerShell", cwd, root });

test("commands without a directory change are allowed", () => {
  assert.equal(bash("ls -la && git status"), null);
  assert.equal(bash('git commit -m "cd into the folder first"'), null);
  assert.equal(ps("Get-ChildItem control; git status"), null);
});

test("Bash: a lasting cd into a subfolder is denied", () => {
  assert.ok(bash("cd control && node -e 1"));
  assert.ok(bash('cd "/c/proj/Södertörn dir/cases/case-05" && cat >> decisions.md <<\'EOF\'\nx\nEOF'));
  assert.ok(bash("cd prototype-booklet; ls"));
  assert.ok(bash("cd .."));
  assert.ok(bash("cd"));
  assert.ok(bash("cd ~"));
  assert.ok(bash("FOO=1 cd control"));
});

test("Bash: temporary moves are allowed", () => {
  assert.equal(bash("(cd control && node -e 1)"), null);
  assert.equal(bash("echo $(cd control && pwd)"), null);
  assert.equal(bash("cd control && npm test && cd .."), null);
  assert.equal(bash('cd "/c/proj/Södertörn dir" && ls'), null);
  assert.equal(bash("cd 'C:\\proj\\Södertörn dir' && ls"), null);
  assert.equal(bash("pushd control && ls && popd"), null);
});

test("Bash: a session already outside the root may cd back to it", () => {
  assert.equal(bash("cd ../.. && ls", root + "\\cases\\case-05"), null);
  assert.ok(bash("ls", root + "\\cases\\case-05") === null);  // no move, nothing to judge
});

test("Bash: heredoc bodies are not commands", () => {
  assert.equal(bash("cat > notes.md <<'EOF'\ncd control\nnpm start\nEOF"), null);
  assert.equal(bash("cat > notes.md <<EOF\n  cd control\nEOF\necho done"), null);
});

test("PowerShell: lasting moves are denied", () => {
  assert.ok(ps("Set-Location control; npm test"));
  assert.ok(ps("cd cases\\case-05"));
  assert.ok(ps("sl -Path control"));
  assert.ok(ps("Push-Location control; npm test"));
  assert.ok(ps("& { Set-Location control }"));  // script blocks do not scope the location
  assert.ok(ps("if ($true) { cd control }"));
});

test("PowerShell: balanced Push/Pop-Location is allowed", () => {
  assert.equal(ps("Push-Location control; npm test; Pop-Location"), null);
  assert.equal(ps("pushd control; npm test; popd"), null);
  assert.equal(ps("Set-Location control; npm test; Set-Location .."), null);
});

test("PowerShell: here-string bodies are not commands", () => {
  assert.equal(ps("git commit -m @'\ncd somewhere\n'@"), null);
});

test("odd input never throws and is allowed", () => {
  assert.equal(check({ command: undefined, tool: "Bash", cwd: root, root }), null);
  assert.equal(check({ command: "", tool: "Bash", cwd: root, root }), null);
  assert.equal(bash('echo "unterminated'), null);
});
