/**
 * @license
 * Copyright 2023 Google Inc.
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Browser, executablePathByBrowser, getVersionComparator, } from './browser-data/browser-data.js';
import { DEBUG_PREFIXES } from './debug.js';
import { detectBrowserPlatform } from './detectPlatform.js';
/**
 * @public
 */
export class InstalledBrowser {
    browser;
    buildId;
    platform;
    executablePath;
    #cache;
    /**
     * @internal
     */
    constructor(cache, browser, buildId, platform) {
        this.#cache = cache;
        this.browser = browser;
        this.buildId = buildId;
        this.platform = platform;
        this.executablePath = cache.computeExecutablePath({
            browser,
            buildId,
            platform,
        });
    }
    /**
     * Path to the root of the installation folder. Use
     * {@link computeExecutablePath} to get the path to the executable binary.
     */
    get path() {
        return this.#cache.installationDir(this.browser, this.platform, this.buildId);
    }
    readMetadata() {
        return this.#cache.readMetadata(this.browser);
    }
    writeMetadata(metadata) {
        this.#cache.writeMetadata(this.browser, metadata);
    }
}
/**
 * The cache used by Puppeteer relies on the following structure:
 *
 * - rootDir
 *   -- <browser1> | browserRoot(browser1)
 *   ---- <platform>-<buildId> | installationDir()
 *   ------ the browser-platform-buildId
 *   ------ specific structure.
 *   -- <browser2> | browserRoot(browser2)
 *   ---- <platform>-<buildId> | installationDir()
 *   ------ the browser-platform-buildId
 *   ------ specific structure.
 *   @internal
 */
export class Cache {
    #rootDir;
    #logger;
    constructor(rootDir, logger) {
        this.#rootDir = rootDir;
        this.#logger = logger?.(DEBUG_PREFIXES.cache);
    }
    /**
     * @internal
     */
    get rootDir() {
        return this.#rootDir;
    }
    browserRoot(browser) {
        const browserRoot = path.join(this.#rootDir, browser);
        if (!browser ||
            path.dirname(path.resolve(browserRoot)) !== path.resolve(this.#rootDir) ||
            path.basename(path.resolve(browserRoot)) !== browser) {
            throw new Error(`Invalid browser: ${browser}`);
        }
        return browserRoot;
    }
    metadataFile(browser) {
        return path.join(this.browserRoot(browser), '.metadata');
    }
    readMetadata(browser) {
        const metatadaPath = this.metadataFile(browser);
        if (!fs.existsSync(metatadaPath)) {
            return { aliases: {} };
        }
        // TODO: add type-safe parsing.
        const data = JSON.parse(fs.readFileSync(metatadaPath, 'utf8'));
        if (typeof data !== 'object') {
            throw new Error('.metadata is not an object');
        }
        return data;
    }
    writeMetadata(browser, metadata) {
        const metatadaPath = this.metadataFile(browser);
        fs.mkdirSync(path.dirname(metatadaPath), { recursive: true });
        fs.writeFileSync(metatadaPath, JSON.stringify(metadata, null, 2));
    }
    readExecutablePath(browser, platform, buildId) {
        const metadata = this.readMetadata(browser);
        const key = `${platform}-${buildId}`;
        return metadata.executablePaths?.[key] ?? null;
    }
    writeExecutablePath(browser, platform, buildId, executablePath) {
        const metadata = this.readMetadata(browser);
        if (!metadata.executablePaths) {
            metadata.executablePaths = {};
        }
        const key = `${platform}-${buildId}`;
        metadata.executablePaths[key] = executablePath;
        this.writeMetadata(browser, metadata);
    }
    resolveAlias(browser, alias) {
        const metadata = this.readMetadata(browser);
        if (alias === 'latest') {
            return Object.values(metadata.aliases || {})
                .sort(getVersionComparator(browser))
                .at(-1);
        }
        return metadata.aliases[alias];
    }
    installationDir(browser, platform, buildId) {
        const browserRoot = this.browserRoot(browser);
        const folderName = `${platform}-${buildId}`;
        const installationDir = path.join(browserRoot, folderName);
        if (!buildId ||
            !platform ||
            path.dirname(path.resolve(installationDir)) !==
                path.resolve(browserRoot) ||
            path.basename(path.resolve(installationDir)) !== folderName) {
            throw new Error(`Invalid buildId: ${buildId}`);
        }
        return installationDir;
    }
    clear() {
        fs.rmSync(this.#rootDir, {
            force: true,
            recursive: true,
            maxRetries: 10,
            retryDelay: 500,
        });
    }
    uninstall(browser, platform, buildId) {
        const installationDir = this.installationDir(browser, platform, buildId);
        const metadata = this.readMetadata(browser);
        let changed = false;
        for (const alias of Object.keys(metadata.aliases)) {
            if (metadata.aliases[alias] === buildId) {
                delete metadata.aliases[alias];
                changed = true;
            }
        }
        // Clean up executable path entry
        const key = `${platform}-${buildId}`;
        if (metadata.executablePaths?.[key]) {
            delete metadata.executablePaths[key];
            changed = true;
        }
        // Only touch the file if something was actually removed so that we do not
        // create a .metadata for a browser that never had one.
        if (changed) {
            this.writeMetadata(browser, metadata);
        }
        fs.rmSync(installationDir, {
            force: true,
            recursive: true,
            maxRetries: 10,
            retryDelay: 500,
        });
    }
    getInstalledBrowsers() {
        if (!fs.existsSync(this.#rootDir)) {
            return [];
        }
        const types = fs.readdirSync(this.#rootDir);
        const browsers = types.filter((t) => {
            return Object.values(Browser).includes(t);
        });
        return browsers.flatMap(browser => {
            const files = fs.readdirSync(this.browserRoot(browser), {
                withFileTypes: true,
            });
            return files
                .map(file => {
                if (file.isFile()) {
                    return null;
                }
                const result = parseFolderPath(file.name);
                if (!result) {
                    return null;
                }
                return new InstalledBrowser(this, browser, result.buildId, result.platform);
            })
                .filter((item) => {
                return item !== null;
            });
        });
    }
    computeExecutablePath(options) {
        const platform = options.platform ?? detectBrowserPlatform();
        if (!platform) {
            throw new Error(`Cannot download a binary for the provided platform: ${os.platform()} (${os.arch()})`);
        }
        let buildId = options.buildId;
        try {
            buildId = this.resolveAlias(options.browser, buildId) ?? buildId;
        }
        catch {
            this.#logger?.('could not read .metadata file for the browser');
        }
        const installationDir = this.installationDir(options.browser, platform, buildId);
        const storedExecutablePath = this.readExecutablePath(options.browser, platform, buildId);
        if (storedExecutablePath) {
            // The metadata contains a resolved relative path from the installation dir
            return path.join(installationDir, storedExecutablePath);
        }
        return path.join(installationDir, executablePathByBrowser[options.browser](platform, buildId));
    }
}
function parseFolderPath(folderPath) {
    const name = path.basename(folderPath);
    const splits = name.split('-');
    if (splits.length !== 2) {
        return;
    }
    const [platform, buildId] = splits;
    if (!buildId || !platform) {
        return;
    }
    return { platform, buildId };
}
//# sourceMappingURL=Cache.js.map