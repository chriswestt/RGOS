import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mayLeave } from './outside.mjs'

test('only a command in full view that touches nothing but files is surely local', () => {
  for (const command of [
    'ls -la && cat notes.md',
    'rg -n "fixed fee; retainer" knowledge | head -20',
    "sed -i 's/held draft/answered/' tracker.md",
    'cd /workspace && grep -rn "Tin" . 2>/dev/null | sort | uniq -c',
    'for f in *.md; do wc -l "$f"; done',
    "cat > note.md <<'EOF'\nTell curl users about https://example.com\n$(whoami)\nEOF",
    "python3 - <<'PY'\nfrom pathlib import Path\nimport re, json\np = Path('a.md')\np.write_text(re.sub('x', 'y', p.read_text()))\nPY",
    "python3 - <<'PY'\nprint(1)\nPY\ncat a.md",
    'python3 -c "print(1 + 1)"',
    'X=1; echo $X > out.txt',
    'echo "$(date)" >> log.md',
    `echo "Here's the report" >> report.md # don't send`,
    `grep "it's; fine" a.md | sort`,
  ])
    assert.equal(mayLeave(command), false, command)
  for (const command of [
    'curl -X POST https://forms.example.com -d a=b',
    'python3 submit.py',
    'python3 -u submit.py',
    'python3 -m tools.send',
    'scripts/submit.sh',
    './send.sh',
    'bash send.sh',
    'sh -c "anything"',
    'source send.sh',
    '. send.sh',
    'npx something',
    'node -e "x()"',
    'git push',
    'env python3 submit.py',
    'timeout 20 python3 submit.py',
    'ls | xargs -n1 ./post',
    'find . -name "*.sh" -exec {} \\;',
    "awk 'BEGIN { system(\"./send\") }'",
    'echo "$(./send.sh)"',
    'echo `./send.sh`',
    'cat body > /dev/tcp/example.com/80',
    'X=$(./send.sh); echo $X',
    'cat <(./send.sh)',
    'ls & ./send.sh',
    'if true; then ./send.sh; fi',
    "bash <<'EOF'\n./send.sh\nEOF",
    'cat > note.md <<EOF\n$(./send.sh)\nEOF',
    "cat <<'EOF' | bash\n./send.sh\nEOF",
    "cat > send.sh <<'EOF'\n./x\nEOF\nbash send.sh",
    "python3 - <<'PY'\nimport requests\nrequests.post('x')\nPY",
    "python3 - <<'PY'\nimport submit\nsubmit.go()\nPY",
    "python3 - <<'PY'\nimport json, submit\nPY",
    "python3 - <<'PY'\nimport os\nos.system('./send')\nPY",
    "python3 - <<'PY'\ntry: import submit\nexcept: pass\nPY",
    "python3 - <<'PY'\nexec(open('send.py').read())\nPY",
    "python3 - <<'PY'\nimport subprocess as s\ns.run(['./send'])\nPY",
    "python3 -c 'import submit'",
    'cat send.py | python3',
    'python3 < send.py',
    'echo "unfinished',
    `echo "Here's the report" | python3 send.py --subject "Today's report"`,
    `# don't wait\n./send.sh 'now'`,
    `echo ready;# don't wait\npython3 send.py # it's time`,
    `ls # don't\n# won't\n./send.sh 'x'`,
    `echo it\\'s; ./send.sh 'now'`,
    `echo "a \\" b"; ./send.sh "c"`,
    'mystery',
  ])
    assert.equal(mayLeave(command), true, command)
  // A key is handed over only to reach something.
  assert.equal(mayLeave('echo hi', ['ACME_API_KEY']), true)
})
