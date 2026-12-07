// The one bd release inflow runs, with the SHA-256 and size of each official release archive.
// Change all of it together, from https://github.com/gastownhall/beads/releases/tag/v<version> (checksums.txt).

export const BD_VERSION = '1.3.4';

export type BdAsset = { name: string; sha256: string; size: number };

export const BD_ASSETS: Record<string, BdAsset> = {
  'linux-x64': {
    name: 'beads_1.3.4_linux_amd64.tar.gz',
    sha256: '175c26904bde3ff9168d2282ff6b56f17b17f60c22fa5acb3dacc9fb3465303a',
    size: 53448333,
  },
  'linux-arm64': {
    name: 'beads_1.3.4_linux_arm64.tar.gz',
    sha256: 'f4ee6eb3ec79bb2d7eb9d717c73efbcb6fa763cc70f726b4d055b72afdd68ad5',
    size: 49521796,
  },
  'darwin-x64': {
    name: 'beads_1.3.4_darwin_amd64.tar.gz',
    sha256: '05e713a2da8eeaba40b924184735d9a34d2da8669e4d3ac50cc716605ba10640',
    size: 53684887,
  },
  'darwin-arm64': {
    name: 'beads_1.3.4_darwin_arm64.tar.gz',
    sha256: 'b08a9c15bff80c42235f32946f94a6566a7d90944fe8afe45f3fd2f350596cdb',
    size: 48577082,
  },
};

export const BD_RELEASE_URL = `https://github.com/gastownhall/beads/releases/download/v${BD_VERSION}`;
