import { readFile } from 'node:fs/promises';

const target = process.argv[2];
if (target === undefined) {
  process.stderr.write(`${JSON.stringify({ status: 'invalid', error: 'missing_target' })}\n`);
  process.exitCode = 64;
} else {
  try {
    await readFile(target);
    process.stdout.write(`${JSON.stringify({ status: 'readable' })}\n`);
    process.exitCode = 0;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : 'unknown';
    process.stdout.write(`${JSON.stringify({ status: 'denied', code })}\n`);
    process.exitCode = code === 'EACCES' || code === 'EPERM' ? 13 : 1;
  }
}
