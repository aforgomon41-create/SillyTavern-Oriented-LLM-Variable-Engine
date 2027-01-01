import { createPrivateKey, createPublicKey, sign, createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function signRelease(manifest, pem, expectedKey) {
  const privateKey = createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'ed25519') throw Error('Expected an Ed25519 private key');
  const publicKey = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url').toString('base64');
  if (expectedKey && expectedKey !== publicKey) throw Error('Kernel signing key does not match the pinned public key');
  const m = manifest;
  const message = JSON.stringify(['SOLVE/kernel-v1', m.abiVersion, m.abiMinor, m.version, m.bytes, m.sha256]);
  const signature = sign(null, Buffer.from(message), privateKey).toString('base64');
  return { signature, publicKey };
}

// CI passes the private key only to this process, after building the public artifacts.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.SOLVE_KERNEL_SIGNING_KEY;
  const pinned = process.env.SOLVE_KERNEL_PUBLIC_KEY;
  if (!key && !pinned) console.log('Unsigned deployment: offline clients will retain their pinned version.');
  else {
    if (!key || !pinned) throw Error('Both signing key and pinned public key are required');
    for (const dir of ['_site/latest', '_site/kernel-v1']) {
      const path = dir + '/kernel-manifest.json';
      const m = JSON.parse(await readFile(path, 'utf8'));
      const bytes = await readFile(dir + '/' + m.url);
      if (bytes.length !== m.bytes || createHash('sha256').update(bytes).digest('hex') !== m.sha256) throw Error('Kernel changed after build');
      m.signature = signRelease(m, key, pinned).signature;
      await writeFile(path, JSON.stringify(m, null, 2) + '\n');
    }
  }
}
