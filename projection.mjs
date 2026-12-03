import { execFile } from 'node:child_process';
import { parentPort, workerData } from 'node:worker_threads';

const { filter, value } = workerData;
const input = JSON.stringify(value);
const child = execFile('jq', ['-c', `first((${filter}) | select(. != null))`],
  { timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 },
  (err, stdout, stderr) => {
    parentPort.postMessage(err ? { error: stderr.trim() || `jq failed: ${err.code ?? err.signal ?? err.name}` }
      : { hit: stdout.trim() });
    parentPort.close();
  });
parentPort.once('message', () => child.kill('SIGKILL'));
// jq can reject the filter before it reads stdin.
child.stdin.on('error', () => {});
child.stdin.end(input);
