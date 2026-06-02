import { readFile } from 'node:fs/promises';

const dockerfile = await readFile(new URL('./Dockerfile', import.meta.url), 'utf8');
const packageJson = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));

const dockerMatch = dockerfile.match(/actor-node-playwright-firefox:\S+-([0-9]+\.[0-9]+\.[0-9]+)/);
const packageVersion = packageJson?.dependencies?.playwright;

if (!dockerMatch)
    throw new Error('Could not determine the Playwright version from the Dockerfile base image.');

if (!packageVersion)
    throw new Error('Missing playwright dependency in package.json.');

const dockerVersion = dockerMatch[1];

if (dockerVersion !== packageVersion) {
    throw new Error(`Playwright version mismatch: Dockerfile uses ${dockerVersion}, package.json uses ${packageVersion}.`);
}

process.stdout.write(`Playwright version check passed: ${dockerVersion}\n`);
