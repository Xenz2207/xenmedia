const storage = require('../src/storage');
const { ensureMissingPosters } = require('../src/downloader');

async function main() {
  console.log(`Data directory: ${storage.DATA_DIR}`);
  const result = await ensureMissingPosters({
    onCreated: (slug) => console.log(`Created: ${slug}`),
    onError: (slug, err) => console.error(`Failed: ${slug}: ${err.message}`),
  });
  storage.rebuildLibraryIndex();
  console.log(`Posters created: ${result.created}; failed: ${result.failed}; skipped: ${result.skipped}`);
  if (result.failed) process.exitCode = 1;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
