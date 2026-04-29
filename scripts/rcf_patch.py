"""
Patch replaceConfigFile in OpenClaw dist to wrap the
tryWriteSingleTopLevelIncludeMutation/writeConfigFile block in a try/catch
that suppresses EACCES when running inside an OpenShell sandbox.

Uses regex matching instead of exact-string matching so minor formatting
or whitespace changes in OpenClaw dist don't cause false misses (#2689).
"""
import re
import sys

p = sys.argv[1]
src = open(p).read()

# Match the block tolerating whitespace/indentation differences.
pat = re.compile(
    r'(?P<pre>[ \t]*)if\s*\(!await\s+tryWriteSingleTopLevelIncludeMutation\('
    r'\{[^}]*?snapshot[^}]*?nextConfig:\s*params\.nextConfig[^}]*?\}\)\)'
    r'\s*await\s+writeConfigFile\(params\.nextConfig,\s*\{[^}]*?\}\s*\);',
    re.DOTALL,
)
m = pat.search(src)
assert m, "tryWriteSingleTopLevelIncludeMutation/writeConfigFile pattern not found in replaceConfigFile"

indent = m.group("pre")
replacement = (
    indent + "try { if (!await tryWriteSingleTopLevelIncludeMutation({\n"
    + indent + "\tsnapshot,\n"
    + indent + "\tnextConfig: params.nextConfig\n"
    + indent + "})) await writeConfigFile(params.nextConfig, {\n"
    + indent + "\tbaseSnapshot: snapshot,\n"
    + indent + "\t...writeOptions,\n"
    + indent + "\t...params.writeOptions\n"
    + indent + '}); } catch(_rcfErr) { if (process.env.OPENSHELL_SANDBOX === "1" && _rcfErr.code === "EACCES") {'
    + ' console.error("[nemoclaw] Config is read-only in sandbox \\u2014 plugin metadata not persisted (plugins auto-load from extensions/)"); }'
    + " else { throw _rcfErr; } }"
)
open(p, "w").write(src[: m.start()] + replacement + src[m.end() :])
print(f"[nemoclaw] rcf_patch applied to {p}")
