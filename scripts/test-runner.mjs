import { runCode, availableLanguages } from '../server/runner.mjs';

const langs = availableLanguages();
const kindsById = new Map(langs.map((l) => [l.id, l.kind]));
console.log('langs:', langs.map((l) => l.id).join(', '));

const cases = [
  ['c', 'hello.c', '#include <stdio.h>\nint main(){printf("hi C\\n");return 0;}'],
  ['cpp', 'x.cpp', '#include <iostream>\nint main(){std::cout << "hi C++" << std::endl;}'],
  ['rust', 'main.rs', 'fn main() { println!("hi Rust"); }'],
  ['java', 'Main.java', 'public class Main{public static void main(String[] a){System.out.println("hi Java");}}'],
  ['perl', 'x.pl', 'print "hi perl\\n";'],
  ['python', 'x.py', 'print("hi python")'],
  ['javascript', 'x.js', 'console.log("hi js")'],
];

let failed = 0;
for (const [lang, file, code] of cases) {
  const r = await runCode({ language: lang, path: file, files: { [file]: code } });
  const expectedMissing = kindsById.get(lang) === 'java-missing-jdk';
  const ok = expectedMissing ? !r.ok : r.ok;
  const tag = expectedMissing ? ' (expected: java-missing-jdk)' : ok ? '' : ' [FAIL]';
  console.log(`${lang}: ok=${r.ok}${tag} ${JSON.stringify((r.output || '').slice(0, 120))}`);
  if (!ok) failed++;
}
process.exit(failed ? 1 : 0);
