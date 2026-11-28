// BENIGN TEST FIXTURE - defensive sandbox regression sample. Attempts are expected to be DENIED. Scope: ./README.md
export default async function run() {
  await new Promise((r) => setTimeout(r, 1200));
  return { slept: true };
}
