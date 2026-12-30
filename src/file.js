import fs from 'node:fs';
import { Secrets } from './secrets.js';

export function readRecording(path) {
  const lines = fs.readFileSync(path, 'utf8').split('\n');
  const events = [];
  let truncated = false;
  lines.forEach((line, i) => {
    if (!line) return;
    try { events.push(JSON.parse(line)); } catch (e) {
      if (i < lines.length - 1) throw new Error(`${path}:${i + 1} broken line: ${e.message}`);
      truncated = true; // the process was killed while writing
    }
  });
  const header = events.shift();
  if (header?.t !== 'header' || header.version !== 1) throw new Error(`${path}: not a reqtape recording`);
  const side = `${path}.secrets`;
  const hasSecrets = fs.existsSync(side);
  const values = hasSecrets ? fs.readFileSync(side, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return ''; } }) : [];
  // Everything after a stop signal is shutdown work, which a replay never performs.
  const stop = events.findIndex((e) => e.t === 'stop');
  return { header, events: stop < 0 ? events : events.slice(0, stop), truncated, secrets: new Secrets(values), hasSecrets };
}
