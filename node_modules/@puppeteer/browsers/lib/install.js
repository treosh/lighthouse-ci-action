/**
 * @license
 * Copyright 2017 Google Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Browser, BrowserPlatform, downloadUrls, } from './browser-data/browser-data.js';
import { Cache, InstalledBrowser } from './Cache.js';
import { debug, DEBUG_PREFIXES } from './debug.js';
import { DefaultProvider } from './DefaultProvider.js';
import { detectBrowserPlatform } from './detectPlatform.js';
import { unpackArchive } from './fileUtil.js';
import { downloadFile, headHttpRequest } from './httpUtil.js';
import { ProgressBar } from './ProgressBar.js';
const times = new Map();
function debugTime(label) {
    times.set(label, process.hrtime());
}
function debugTimeEnd(label, logger) {
    const end = process.hrtime();
    const start = times.get(label);
    if (!start) {
        return;
    }
    const duration = end[0] * 1000 + end[1] / 1e6 - (start[0] * 1000 + start[1] / 1e6); // calculate duration in milliseconds
    logger?.(DEBUG_PREFIXES.install)?.(`Duration for ${label}: ${duration}ms`);
}
/**
 * Thrown when an installation folder is present but does not hold a browser
 * that can be launched.
 *
 * @internal
 */
export class IncompleteInstallationError extends Error {
}
/**
 * Install using custom provider plugins.
 * Tries each provider in order until one succeeds.
 * Falls back to default provider if all custom providers fail.
 *
 * @internal
 */
async function installWithProviders(options) {
    if (!options.platform) {
        throw new Error('Platform must be defined');
    }
    const logger = options.logger;
    const cache = new Cache(options.cacheDir, options.logger);
    const browserRoot = cache.browserRoot(options.browser);
    // Build provider list with proper fallback behavior
    const providers = [...(options.providers || [])];
    // If custom baseUrl is provided, add it as a provider
    if (options.baseUrl) {
        providers.push(new DefaultProvider(options.baseUrl));
    }
    // Always add default provider as final fallback
    // (unless custom baseUrl is provided and forceFallbackForTesting is false)
    if (!options.baseUrl || options.forceFallbackForTesting) {
        providers.push(new DefaultProvider());
    }
    const downloadOptions = {
        browser: options.browser,
        platform: options.platform,
        buildId: options.buildId,
        progressCallback: options.downloadProgressCallback === 'default'
            ? await makeProgressCallback(options.browser, options.buildIdAlias ?? options.buildId)
            : options.downloadProgressCallback,
    };
    const errors = [];
    for (const provider of providers) {
        try {
            // Check: does this provider support this browser/platform?
            if (!(await provider.supports(downloadOptions))) {
                logger?.(DEBUG_PREFIXES.install)?.(`Provider ${provider.getName()} does not support ${options.browser} on ${options.platform}`);
                continue;
            }
            // Warn if using non-default provider
            if (!(provider instanceof DefaultProvider)) {
                logger?.(DEBUG_PREFIXES.install)?.(`⚠️  Using custom downloader: ${provider.getName()}`);
                logger?.(DEBUG_PREFIXES.install)?.(`⚠️  Puppeteer does not guarantee compatibility with non-default providers`);
            }
            logger?.(DEBUG_PREFIXES.install)?.(`Trying provider: ${provider.getName()} for ${options.browser} ${options.buildId}`);
            // Get download URL from provider
            const url = await provider.getDownloadUrl(downloadOptions);
            if (!url) {
                logger?.(DEBUG_PREFIXES.install)?.(`Provider ${provider.getName()} returned no URL for ${options.browser} ${options.buildId}`);
                continue;
            }
            logger?.(DEBUG_PREFIXES.install)?.(`Successfully got URL from ${provider.getName()}: ${url}`);
            if (!existsSync(browserRoot)) {
                await mkdir(browserRoot, { recursive: true });
            }
            // Download and install using the URL from the provider
            return await installUrl(url, options, provider, logger);
        }
        catch (err) {
            logger?.(DEBUG_PREFIXES.install)?.(`Provider ${provider.getName()} failed: ${err.message}`);
            errors.push({
                providerName: provider.getName(),
                error: err,
            });
            // Continue to next provider
        }
    }
    // All providers failed
    const errorDetails = errors
        .map(e => {
        return `  - ${e.providerName}: ${e.error.message}`;
    })
        .join('\n');
    const message = `All providers failed for ${options.browser} ${options.buildId}:\n${errorDetails}`;
    if (errors.length > 0 &&
        errors.every(e => {
            return e.error instanceof IncompleteInstallationError;
        })) {
        throw new IncompleteInstallationError(message);
    }
    throw new Error(message);
}
export async function install(options) {
    if (options.retry !== undefined &&
        (!Number.isInteger(options.retry) || options.retry < 0)) {
        throw new TypeError('Invalid retry value: must be a non-negative integer');
    }
    const platform = options.platform ?? detectBrowserPlatform();
    if (!platform) {
        throw new Error(`Cannot download a binary for the provided platform: ${os.platform()} (${os.arch()})`);
    }
    // Always use plugin architecture (uses default provider if none specified)
    return await installWithProviders({
        ...options,
        platform,
        unpack: options.unpack ?? true,
        logger: options.logger ?? debug,
        providers: options.providers ?? [],
    });
}
async function installDeps(installedBrowser, logger) {
    if (process.platform !== 'linux' ||
        (installedBrowser.platform !== BrowserPlatform.LINUX &&
            installedBrowser.platform !== BrowserPlatform.LINUX_ARM)) {
        return;
    }
    // Currently, only Debian-like deps are supported.
    const depsPath = path.join(path.dirname(installedBrowser.executablePath), 'deb.deps');
    if (!existsSync(depsPath)) {
        logger?.(DEBUG_PREFIXES.install)?.(`deb.deps file was not found at ${depsPath}`);
        return;
    }
    const data = readFileSync(depsPath, 'utf-8').split('\n').join(',');
    if (process.getuid?.() !== 0) {
        throw new Error('Installing system dependencies requires root privileges');
    }
    let result = spawnSync('apt-get', ['-v']);
    if (result.status !== 0) {
        throw new Error('Failed to install system dependencies: apt-get does not seem to be available');
    }
    logger?.(DEBUG_PREFIXES.install)?.(`Trying to install dependencies: ${data}`);
    result = spawnSync('apt-get', [
        'satisfy',
        '-y',
        data,
        '--no-install-recommends',
    ]);
    if (result.status !== 0) {
        throw new Error(`Failed to install system dependencies: status=${result.status},error=${result.error},stdout=${result.stdout.toString('utf8')},stderr=${result.stderr.toString('utf8')}`);
    }
    logger?.(DEBUG_PREFIXES.install)?.(`Installed system dependencies ${data}`);
}
const STAGING_DIR_PREFIX = '.install-tmp-';
function isConcurrentPublishError(error) {
    if (!error || typeof error !== 'object' || !('code' in error)) {
        return false;
    }
    const code = error.code;
    return (code === 'EEXIST' ||
        code === 'ENOTEMPTY' ||
        code === 'EPERM' ||
        code === 'EACCES' ||
        // On Windows, renaming onto a destination that another process has
        // just published (and may still hold open) can fail with EBUSY.
        code === 'EBUSY');
}
async function removePathBestEffort(targetPath, logger) {
    try {
        await rm(targetPath, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
        });
    }
    catch (error) {
        logger?.(DEBUG_PREFIXES.install)?.(`Failed to remove ${targetPath}: ${error}`);
    }
}
async function installUrl(url, options, provider, logger) {
    if (!provider) {
        throw new Error('Provider is required for installation');
    }
    options.platform ??= detectBrowserPlatform();
    if (!options.platform) {
        throw new Error(`Cannot download a binary for the provided platform: ${os.platform()} (${os.arch()})`);
    }
    let downloadProgressCallback = options.downloadProgressCallback;
    if (downloadProgressCallback === 'default') {
        downloadProgressCallback = await makeProgressCallback(options.browser, options.buildIdAlias ?? options.buildId);
    }
    const fileName = decodeURIComponent(url.toString()).split('/').pop();
    assert(fileName, `A malformed download URL was found: ${url}.`);
    const cache = new Cache(options.cacheDir, options.logger);
    const browserRoot = cache.browserRoot(options.browser);
    const outputPath = cache.installationDir(options.browser, options.platform, options.buildId);
    const archiveName = `${options.buildId}-${fileName}`;
    const archivePath = path.join(browserRoot, archiveName);
    if (path.dirname(path.resolve(archivePath)) !== path.resolve(browserRoot) ||
        path.basename(path.resolve(archivePath)) !== archiveName) {
        throw new Error(`Invalid archive path: ${archiveName}`);
    }
    if (!existsSync(browserRoot)) {
        await mkdir(browserRoot, { recursive: true });
    }
    if (options.expectedHash) {
        logger?.(DEBUG_PREFIXES.install)?.(`Using provided checksum for ${fileName}: ${options.expectedHash}`);
    }
    if (!options.unpack) {
        if (existsSync(archivePath)) {
            return archivePath;
        }
        const stagingDir = await mkdtemp(path.join(browserRoot, STAGING_DIR_PREFIX));
        const stagedArchivePath = path.join(stagingDir, archiveName);
        try {
            logger?.(DEBUG_PREFIXES.install)?.(`Downloading binary from ${url}`);
            try {
                debugTime('download');
                await downloadFile(url, stagedArchivePath, downloadProgressCallback, options.expectedHash, options.retry);
            }
            finally {
                debugTimeEnd('download', logger);
            }
            try {
                await rename(stagedArchivePath, archivePath);
            }
            catch (error) {
                if (isConcurrentPublishError(error) && existsSync(archivePath)) {
                    return archivePath;
                }
                throw error;
            }
            return archivePath;
        }
        finally {
            await removePathBestEffort(stagingDir, logger);
        }
    }
    // Get executable path from provider once (used for both cached and new installations)
    const relativeExecutablePath = await provider.getExecutablePath({
        browser: options.browser,
        buildId: options.buildId,
        platform: options.platform,
    });
    logger?.(DEBUG_PREFIXES.install)?.(`Using executable path from provider: ${relativeExecutablePath}`);
    const installedBrowser = new InstalledBrowser(cache, options.browser, options.buildId, options.platform);
    // Write metadata for the installation (only for non-default providers)
    if (!(provider instanceof DefaultProvider)) {
        cache.writeExecutablePath(options.browser, options.platform, options.buildId, relativeExecutablePath);
    }
    if (existsSync(outputPath)) {
        if (!existsSync(installedBrowser.executablePath)) {
            throw new IncompleteInstallationError(`The browser folder (${outputPath}) exists but the executable (${installedBrowser.executablePath}) is missing. ` +
                `An earlier install of this build probably did not finish. ` +
                `Delete ${outputPath} and install the browser again.`);
        }
        writeBuildIdAlias(installedBrowser, options.buildIdAlias);
        await runSetup(installedBrowser, logger);
        if (options.installDeps) {
            await installDeps(installedBrowser, logger);
        }
        return installedBrowser;
    }
    const stagingDir = await mkdtemp(path.join(browserRoot, STAGING_DIR_PREFIX));
    let usedExistingArchive = false;
    try {
        let archiveToUnpack;
        // Check if archive already exists (e.g., from unpack: false or a custom provider).
        if (existsSync(archivePath)) {
            logger?.(DEBUG_PREFIXES.install)?.(`Using existing archive at ${archivePath}`);
            archiveToUnpack = archivePath;
            usedExistingArchive = true;
        }
        else {
            archiveToUnpack = path.join(stagingDir, archiveName);
            logger?.(DEBUG_PREFIXES.install)?.(`Downloading binary from ${url}`);
            try {
                debugTime('download');
                await downloadFile(url, archiveToUnpack, downloadProgressCallback, options.expectedHash, options.retry);
            }
            finally {
                debugTimeEnd('download', logger);
            }
        }
        const stagedOutputPath = path.join(stagingDir, 'extracted');
        logger?.(DEBUG_PREFIXES.install)?.(`Installing ${archiveToUnpack} to ${outputPath}`);
        try {
            debugTime('extract');
            await unpackArchive(archiveToUnpack, stagedOutputPath, options.logger);
        }
        finally {
            debugTimeEnd('extract', logger);
        }
        try {
            await rename(stagedOutputPath, outputPath);
        }
        catch (error) {
            if (isConcurrentPublishError(error) && existsSync(outputPath)) {
                if (!existsSync(installedBrowser.executablePath)) {
                    throw new IncompleteInstallationError(`The browser folder (${outputPath}) exists but the executable (${installedBrowser.executablePath}) is missing. ` +
                        `An earlier install of this build probably did not finish. ` +
                        `Delete ${outputPath} and install the browser again.`);
                }
                logger?.(DEBUG_PREFIXES.install)?.(`Installation at ${outputPath} was completed concurrently; reusing existing installation`);
            }
            else {
                throw error;
            }
        }
        writeBuildIdAlias(installedBrowser, options.buildIdAlias);
        await runSetup(installedBrowser, logger);
        if (options.installDeps) {
            await installDeps(installedBrowser, logger);
        }
        return installedBrowser;
    }
    finally {
        if (usedExistingArchive) {
            await removePathBestEffort(archivePath, logger);
        }
        await removePathBestEffort(stagingDir, logger);
    }
}
async function runSetup(installedBrowser, logger) {
    // On Windows for Chrome invoke setup.exe to configure sandboxes.
    if ((installedBrowser.platform === BrowserPlatform.WIN32 ||
        installedBrowser.platform === BrowserPlatform.WIN64) &&
        installedBrowser.browser === Browser.CHROME &&
        installedBrowser.platform === detectBrowserPlatform()) {
        try {
            debugTime('permissions');
            const browserDir = path.dirname(installedBrowser.executablePath);
            const setupExePath = path.join(browserDir, 'setup.exe');
            if (!existsSync(setupExePath)) {
                return;
            }
            spawnSync(path.join(browserDir, 'setup.exe'), [`--configure-browser-in-directory=` + browserDir], {
                shell: false,
            });
            // TODO: Handle error here. Currently the setup.exe sometimes
            // errors although it sets the permissions correctly.
        }
        finally {
            debugTimeEnd('permissions', logger);
        }
    }
}
function writeBuildIdAlias(installedBrowser, buildIdAlias) {
    if (!buildIdAlias) {
        return;
    }
    const metadata = installedBrowser.readMetadata();
    // Skip the write if nothing changes so that re-running an install does not
    // require a writable cache.
    if (metadata.aliases[buildIdAlias] === installedBrowser.buildId) {
        return;
    }
    metadata.aliases[buildIdAlias] = installedBrowser.buildId;
    installedBrowser.writeMetadata(metadata);
}
/**
 *
 * @public
 */
export async function uninstall(options) {
    const platform = options.platform ?? detectBrowserPlatform();
    if (!platform) {
        throw new Error(`Cannot detect the browser platform for: ${os.platform()} (${os.arch()})`);
    }
    new Cache(options.cacheDir).uninstall(options.browser, platform, options.buildId);
}
/**
 * Returns metadata about browsers installed in the cache directory.
 *
 * @public
 */
export async function getInstalledBrowsers(options) {
    return new Cache(options.cacheDir).getInstalledBrowsers();
}
/**
 * @public
 */
export async function canDownload(options) {
    const platform = options.platform ?? detectBrowserPlatform();
    if (!platform) {
        throw new Error(`Cannot download a binary for the provided platform: ${os.platform()} (${os.arch()})`);
    }
    // Always use plugin architecture (uses default provider if none specified)
    const providers = [
        ...(options.providers || []),
        new DefaultProvider(options.baseUrl),
    ];
    const downloadOptions = {
        browser: options.browser,
        platform,
        buildId: options.buildId,
    };
    // Check if any provider can provide a valid, downloadable URL
    for (const provider of providers) {
        if (!(await provider.supports(downloadOptions))) {
            continue;
        }
        const url = await provider.getDownloadUrl(downloadOptions);
        if (url && (await headHttpRequest(url))) {
            return true;
        }
    }
    return false;
}
/**
 * Retrieves a URL for downloading the binary archive of a given browser.
 *
 * The archive is bound to the specific platform and build ID specified.
 *
 * @public
 */
export function getDownloadUrl(browser, platform, buildId, baseUrl) {
    return new URL(downloadUrls[browser](platform, buildId, baseUrl));
}
/**
 * @internal
 */
export async function makeProgressCallback(browser, buildId) {
    let ticker;
    let lastDownloadedBytes = 0;
    return (downloadedBytes, totalBytes) => {
        if (!ticker) {
            ticker = ProgressBar.createBarTicker(`Downloading ${browser} ${buildId} - ${toMegabytes(totalBytes)}`, totalBytes);
        }
        const delta = downloadedBytes - lastDownloadedBytes;
        lastDownloadedBytes = downloadedBytes;
        ticker(delta);
    };
}
function toMegabytes(bytes) {
    const mb = bytes / 1000 / 1000;
    return `${Math.round(mb * 10) / 10} MB`;
}
//# sourceMappingURL=install.js.map