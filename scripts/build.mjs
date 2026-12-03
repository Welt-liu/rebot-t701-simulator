import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const sdk = join(root, '..', 'T701-SDK');
const bundledModels = existsSync(join(root, 'models', 'T701-HT.urdf'));
const model = bundledModels ? join(root, 'models') : join(sdk, 'T701-HT_URDF');
const dist = join(root, 'dist');

async function listFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const paths = await Promise.all(entries.map((entry) => entry.isDirectory()
    ? listFiles(join(directory, entry.name)) : [join(directory, entry.name)]));
  return paths.flat().sort();
}

// Put every runtime resource under a content version. Relative ESM imports and
// MuJoCo's wasm URL then inherit the same version without rewriting vendor code.
const deps = join(root, 'node_modules');
const inputs = [
  ...await listFiles(join(root, 'src')),
  ...await listFiles(model),
  ...await listFiles(join(deps, 'three', 'build')),
  ...await listFiles(join(deps, 'three', 'examples', 'jsm', 'controls')),
  join(deps, 'three', 'examples', 'jsm', 'loaders', 'STLLoader.js'),
  join(deps, '@mujoco/mujoco/mujoco.js'), join(deps, '@mujoco/mujoco/mujoco.wasm'),
  join(root, 'index.html'), join(root, 'styles.css'), join(root, 'sw.js'),
  fileURLToPath(import.meta.url),
];
const hash = createHash('sha256');
for (const path of inputs) {
  hash.update(path.slice(root.length));
  hash.update(await readFile(path));
}
const version = hash.digest('hex').slice(0, 16);
const assetBase = `assets/${version}`;
const output = join(dist, assetBase);
await rm(dist, { recursive: true, force: true });

// Weld triangles in 1.5 mm cells to keep the original CAD meshes practical for
// browser rendering and below MuJoCo's binary STL triangle limit.
function compactStl(input, filename) {
  const stride = 50;
  const header = 84;
  const cell = 0.0015;
  if (input.length < header || input.readUInt32LE(80) * stride + header !== input.length) {
    throw new Error(`${filename} must be a binary STL`);
  }
  const output = Buffer.alloc(input.length);
  const vertices = new Map();
  const faces = new Set();
  const canonical = [];
  const indices = new Array(3);
  let end = header;

  for (let offset = header; offset < input.length; offset += stride) {
    for (let vertex = 0; vertex < 3; vertex += 1) {
      const start = offset + 12 + vertex * 12;
      const x = input.readFloatLE(start);
      const y = input.readFloatLE(start + 4);
      const z = input.readFloatLE(start + 8);
      const key = `${Math.round(x / cell)},${Math.round(y / cell)},${Math.round(z / cell)}`;
      if (!vertices.has(key)) {
        vertices.set(key, canonical.length);
        canonical.push([x, y, z]);
      }
      indices[vertex] = vertices.get(key);
    }

    const [a, b, c] = indices;
    if (a === b || b === c || a === c) continue;
    const face = [...indices].sort((left, right) => left - right).join(',');
    if (faces.has(face)) continue;

    const [ax, ay, az] = canonical[a];
    const [bx, by, bz] = canonical[b];
    const [cx, cy, cz] = canonical[c];
    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const length = Math.hypot(nx, ny, nz);
    if (length < 1e-12) continue;

    faces.add(face);
    output.writeFloatLE(nx / length, end);
    output.writeFloatLE(ny / length, end + 4);
    output.writeFloatLE(nz / length, end + 8);
    for (let vertex = 0; vertex < 3; vertex += 1) {
      const start = end + 12 + vertex * 12;
      const [x, y, z] = canonical[indices[vertex]];
      output.writeFloatLE(x, start);
      output.writeFloatLE(y, start + 4);
      output.writeFloatLE(z, start + 8);
    }
    end += stride;
  }

  if (faces.size < 4 || faces.size > 200_000) {
    throw new Error(`${filename} has ${faces.size} faces after compaction`);
  }
  output.writeUInt32LE(faces.size, 80);
  return output.subarray(0, end);
}

await Promise.all(['models/meshes', 'vendor/mujoco', 'vendor/three', 'licenses'].map((directory) =>
  mkdir(join(output, directory), { recursive: true }),
));

const files = {
  'styles.css': join(root, 'styles.css'),
  'models/T701-HT.urdf': bundledModels ? join(model, 'T701-HT.urdf') : join(model, 'urdf', 'T701-HT.urdf'),
  'licenses/T701-SDK.txt': bundledModels ? join(root, 'licenses', 'T701-SDK.txt') : join(sdk, 'LICENSE'),
  'licenses/Three.js.txt': join(deps, 'three', 'LICENSE'),
  'licenses/MuJoCo.txt': join(root, 'licenses', 'MuJoCo.txt'),
  'vendor/mujoco/mujoco.js': join(deps, '@mujoco/mujoco/mujoco.js'),
  'vendor/mujoco/mujoco.wasm': join(deps, '@mujoco/mujoco/mujoco.wasm'),
  'vendor/three/three.module.js': join(deps, 'three/build/three.module.js'),
  'vendor/three/three.core.js': join(deps, 'three/build/three.core.js'),
  'vendor/three/STLLoader.js': join(deps, 'three/examples/jsm/loaders/STLLoader.js'),
  'vendor/three/OrbitControls.js': join(deps, 'three/examples/jsm/controls/OrbitControls.js'),
  'vendor/three/TransformControls.js': join(deps, 'three/examples/jsm/controls/TransformControls.js'),
};
await Promise.all([
  cp(join(root, 'src'), join(output, 'src'), { recursive: true }),
  ...Object.entries(files).map(([destination, source]) => copyFile(source, join(output, destination))),
]);

const html = (await readFile(join(root, 'index.html'), 'utf8'))
  .replaceAll('./styles.css', `./${assetBase}/styles.css`)
  .replaceAll('./vendor/', `./${assetBase}/vendor/`)
  .replaceAll('./src/main.js', `./${assetBase}/src/main.js`);
await writeFile(join(dist, 'index.html'), html);
await writeFile(join(dist, 'sw.js'), (await readFile(join(root, 'sw.js'), 'utf8')).replace('__ASSET_VERSION__', version));
await writeFile(join(dist, '.nojekyll'), '');

let total = 0;
const meshDirectory = join(model, 'meshes');
for (const filename of (await readdir(meshDirectory)).filter((name) => /\.stl$/i.test(name)).sort()) {
  const bytes = await readFile(join(meshDirectory, filename));
  const mesh = bundledModels ? bytes : compactStl(bytes, basename(filename));
  await writeFile(join(output, 'models', 'meshes', filename), mesh);
  await writeFile(join(output, 'models', 'meshes', `${filename}.gzbin`), gzipSync(mesh, { level: 9 }));
  total += mesh.length;
}
const wasm = await readFile(join(output, 'vendor/mujoco/mujoco.wasm'));
await writeFile(join(output, 'vendor/mujoco/mujoco.wasm.gzbin'), gzipSync(wasm, { level: 9 }));

// Optional HTTP compression for the bundled server. Static hosts can serve the
// same build; meshes/WASM use explicit gzbin files regardless of host settings.
for (const path of [...await listFiles(output), join(dist, 'index.html')]) {
  if (/\.(js|css|html|urdf)$/.test(path)) {
    await writeFile(`${path}.gz`, gzipSync(await readFile(path), { level: 9 }));
  }
}
console.log(`T701-HT ready in dist/ (version ${version}, ${(total / 1e6).toFixed(1)} MB of CAD meshes).`);
