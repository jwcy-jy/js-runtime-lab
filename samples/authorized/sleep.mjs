export default async function run() {
  await new Promise((r) => setTimeout(r, 1200));
  return { slept: true };
}
