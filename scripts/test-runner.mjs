import { runCode, availableLanguages } from '../server/runner.mjs';

console.log('langs:', availableLanguages().map((l) => l.id).join(', '));

const cases = [
  ['c', 'hello.c', '#include <stdio.h>\nint main(){printf("hi C\\n");return 0;}'],
  ['cpp', 'x.cpp', '#include <iostream>\nint main(){std::cout << "hi C++" << std::endl;}'],
  ['java', 'Main.java', 'public class Main{public static void main(String[] a){System.out.println("hi Java");}}'],
  ['perl', 'x.pl', 'print "hi perl\\n";'],
  ['python', 'x.py', 'print("hi python")'],
  ['javascript', 'x.js', 'console.log("hi js")'],
];

for (const [lang, file, code] of cases) {
  const r = await runCode({ language: lang, path: file, files: { [file]: code } });
  console.log(`${lang}: ok=${r.ok} ${JSON.stringify((r.output || '').slice(0, 120))}`);
}
process.exit(0);
