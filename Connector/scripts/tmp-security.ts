async function main() {
  const { runSecurityBaseline } = await import('../src/lib/deplai-build/security-baseline');
  const started = Date.now();
  const result = await runSecurityBaseline(process.argv[2]);
  console.log(JSON.stringify({ ms: Date.now() - started, ...result }, null, 2));
}
void main();
