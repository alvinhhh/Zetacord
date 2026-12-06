const { fail } = require('./administration/common');
const formats = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
]);
async function readImage(file, megabytes, fetchImpl = fetch) {
  const url = new URL(file.url),
    limit = megabytes * 1024 * 1024,
    format = formats.get(file.contentType);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.host) ||
    !url.pathname.startsWith('/attachments/') ||
    !format ||
    file.size > limit
  )
    fail('Choose a Discord image attachment up to ' + megabytes + ' MiB.');
  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) fail('The image attachment is unavailable.');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) fail('Image exceeds ' + megabytes + ' MiB.');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  const valid =
    format === 'png'
      ? bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      : format === 'jpg'
        ? bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
        : format === 'gif'
          ? ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))
          : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!valid) fail('The attachment does not match its image type.');
  return { bytes, format };
}
module.exports = { readImage };
