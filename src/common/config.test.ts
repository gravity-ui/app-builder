import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {getProjectConfig, normalizeConfig} from './config.js';
import type {ClientConfig, CssLoaderOptions} from './models/index.js';

describe('server tsconfig', () => {
    it.each(['dev', 'build'])(
        'resolves the config relative to the app root in %s',
        async (mode) => {
            const {server} = await normalizeConfig(
                {server: {tsconfig: 'tsconfig.server.json'}},
                mode,
            );

            expect(server.tsconfig).toBe(path.resolve('tsconfig.server.json'));
        },
    );

    it('preserves an absolute config path', async () => {
        const tsconfig = path.resolve('configs/server.json');
        const {server} = await normalizeConfig({server: {tsconfig}});

        expect(server.tsconfig).toBe(tsconfig);
    });

    it('keeps default config discovery when omitted', async () => {
        const {server} = await normalizeConfig({server: {}});

        expect(server.tsconfig).toBeUndefined();
    });
});

describe('configuration loading', () => {
    it('loads a conditional ESM config', async () => {
        const configDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'app-builder-config-'));
        const configPath = path.join(configDir, 'app-builder.config.mjs');

        await fs.promises.writeFile(
            configPath,
            "export default (command, env) => ({lib: {internalDirs: [command + '-' + env.channel]}});",
        );

        try {
            await expect(
                getProjectConfig('build', {
                    config: configPath,
                    // yargs types this as the pre-coercion string array.
                    env: {channel: 'next'} as unknown as string[],
                }),
            ).resolves.toMatchObject({
                lib: {internalDirs: ['build-next']},
            });
        } finally {
            await fs.promises.rm(configDir, {recursive: true, force: true});
        }
    });
});

// Type guard for url filter
function isUrlFilterObject(
    url: CssLoaderOptions['url'],
): url is {filter: (url: string, resourcePath: string) => boolean} {
    return typeof url === 'object' && url !== null && 'filter' in url;
}

describe('cssLoader configuration', () => {
    it('should apply default cssLoader config when not specified', async () => {
        const clientConfig: ClientConfig = {};
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig).toEqual({
            url: {
                filter: expect.any(Function),
            },
            sourceMap: true,
            modules: {
                auto: true,
                localIdentName: '[name]__[local]--[hash:base64:5]',
                exportLocalsConvention: 'camelCase',
            },
        });

        // Check that url filter works correctly
        const url = normalized.client.cssLoaderConfig.url;
        if (isUrlFilterObject(url)) {
            expect(url.filter('data:image/png;base64,abc', '/path/to/file.css')).toBe(false);
            expect(url.filter('./image.png', '/path/to/file.css')).toBe(true);
        }
    });

    it('should merge user cssLoader config with defaults', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                modules: {
                    localIdentName: '[local]--[hash:base64:8]',
                    exportLocalsConvention: 'camelCaseOnly',
                },
                sourceMap: false,
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig).toEqual({
            url: {
                filter: expect.any(Function),
            },
            sourceMap: false,
            modules: {
                auto: true,
                localIdentName: '[local]--[hash:base64:8]',
                exportLocalsConvention: 'camelCaseOnly',
            },
        });
    });

    it('should allow complete override of cssLoader config', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                url: false,
                import: false,
                modules: false,
                sourceMap: false,
                esModule: false,
                exportType: 'array',
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig).toEqual({
            url: false,
            import: false,
            modules: false,
            sourceMap: false,
            esModule: false,
            exportType: 'array',
        });
    });

    it('should allow partial override of modules config', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                modules: {
                    localIdentName: 'custom-[local]',
                },
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.modules).toEqual({
            auto: true,
            localIdentName: 'custom-[local]',
            exportLocalsConvention: 'camelCase',
        });
    });

    it('should allow modules to be a boolean', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                modules: true,
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.modules).toBe(true);
    });

    it('should allow modules to be a string', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                modules: 'local',
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.modules).toBe('local');
    });

    it('should allow url to be a boolean', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                url: false,
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.url).toBe(false);
    });

    it('should allow url to be an object with filter', async () => {
        const customFilter = (url: string) => url.endsWith('.png');
        const clientConfig: ClientConfig = {
            cssLoader: {
                url: {
                    filter: customFilter,
                },
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.url).toEqual({
            filter: customFilter,
        });
    });

    it('should respect disableSourceMapGeneration for sourceMap', async () => {
        const clientConfig: ClientConfig = {
            disableSourceMapGeneration: true,
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.sourceMap).toBe(false);
    });

    it('should allow user to override sourceMap even with disableSourceMapGeneration', async () => {
        const clientConfig: ClientConfig = {
            disableSourceMapGeneration: true,
            cssLoader: {
                sourceMap: true,
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.sourceMap).toBe(true);
    });

    it('should allow import to be a boolean', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                import: false,
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.import).toBe(false);
    });

    it('should allow import to be an object with filter', async () => {
        const customFilter = (_url: string, media: string) => media === 'screen';
        const clientConfig: ClientConfig = {
            cssLoader: {
                import: {
                    filter: customFilter,
                },
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.import).toEqual({
            filter: customFilter,
        });
    });

    it('should allow setting exportType', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                exportType: 'css-style-sheet',
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.exportType).toBe('css-style-sheet');
    });

    it('should allow setting esModule', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                esModule: false,
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.esModule).toBe(false);
    });

    it('should allow complex modules configuration', async () => {
        const clientConfig: ClientConfig = {
            cssLoader: {
                modules: {
                    auto: /\.module\.css$/,
                    mode: 'local',
                    localIdentName: '[path][name]__[local]--[hash:base64:5]',
                    localIdentContext: 'src',
                    localIdentHashSalt: 'custom-salt',
                    localIdentHashFunction: 'sha256',
                    localIdentHashDigest: 'hex',
                    localIdentHashDigestLength: 10,
                    hashStrategy: 'resource-path-and-local-name',
                    namedExport: true,
                    exportGlobals: true,
                    exportLocalsConvention: 'dashes',
                    exportOnlyLocals: false,
                },
            },
        };
        const normalized = await normalizeConfig({client: clientConfig});

        expect(normalized.client.cssLoaderConfig.modules).toEqual({
            auto: /\.module\.css$/,
            mode: 'local',
            localIdentName: '[path][name]__[local]--[hash:base64:5]',
            localIdentContext: 'src',
            localIdentHashSalt: 'custom-salt',
            localIdentHashFunction: 'sha256',
            localIdentHashDigest: 'hex',
            localIdentHashDigestLength: 10,
            hashStrategy: 'resource-path-and-local-name',
            namedExport: true,
            exportGlobals: true,
            exportLocalsConvention: 'dashes',
            exportOnlyLocals: false,
        });
    });
});

describe('server swcOptions.rootDir', () => {
    it('resolves rootDir against the app root and moves the default outputPath under it', async () => {
        const app = process.cwd();
        const {server} = await normalizeConfig({
            server: {compiler: 'swc', swcOptions: {rootDir: '..'}},
        });

        expect(server.swcOptions?.rootDir).toBe(path.dirname(app));
        expect(server.outputPath).toBe(path.join(app, 'dist', path.basename(app), 'src/server'));
    });

    it('keeps an explicit outputPath', async () => {
        const {server} = await normalizeConfig({
            server: {compiler: 'swc', outputPath: 'custom', swcOptions: {rootDir: '..'}},
        });

        expect(server.outputPath).toBe(path.join(process.cwd(), 'dist/custom'));
    });

    it('fails when rootDir does not contain the app root', async () => {
        await expect(
            normalizeConfig({server: {compiler: 'swc', swcOptions: {rootDir: 'src'}}}),
        ).rejects.toThrow(/must contain/);
    });
});

describe('publicPathFallback', () => {
    it('normalizes backup roots with Module Federation enabled', async () => {
        const result = await normalizeConfig(
            {
                client: {
                    moduleFederation: {name: 'organization'},
                    publicPathFallback: [
                        'https://backup.test/center',
                        'https://backup.test/center/',
                    ],
                },
            },
            'build',
        );
        expect(result.client.publicPathFallbacks).toEqual([
            {publicPath: 'https://backup.test/center/'},
        ]);
    });
});

describe('chunkRetry', () => {
    it('floors the retries count and keeps the delay', async () => {
        const result = await normalizeConfig(
            {client: {chunkRetry: {retries: 2.7, delay: 1000}}},
            'build',
        );
        expect(result.client.chunkRetry).toEqual({retries: 2, delay: 1000});
    });

    it('defaults the delay to 0', async () => {
        const result = await normalizeConfig({client: {chunkRetry: {retries: 1}}}, 'build');
        expect(result.client.chunkRetry).toEqual({retries: 1, delay: 0});
    });

    it.each([0, -1, Infinity, NaN])('disables retrying for retries %p', async (retries) => {
        const result = await normalizeConfig({client: {chunkRetry: {retries}}}, 'build');
        expect(result.client.chunkRetry).toBeUndefined();
    });

    it.each([Infinity, NaN, -100])('clamps delay %p to 0', async (delay) => {
        const result = await normalizeConfig({client: {chunkRetry: {retries: 2, delay}}}, 'build');
        expect(result.client.chunkRetry).toEqual({retries: 2, delay: 0});
    });

    it('is disabled in dev mode', async () => {
        const result = await normalizeConfig(
            {client: {chunkRetry: {retries: 2, delay: 100}}},
            'dev',
        );
        expect(result.client.chunkRetry).toBeUndefined();
    });
});
