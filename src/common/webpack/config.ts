import * as path from 'node:path';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import webpack from 'webpack';
import {CleanWebpackPlugin} from 'clean-webpack-plugin';
import {WebpackManifestPlugin} from 'webpack-manifest-plugin';
import ForkTsCheckerWebpackPlugin from 'fork-ts-checker-webpack-plugin';
import MiniCSSExtractPlugin from 'mini-css-extract-plugin';
import {BundleAnalyzerPlugin} from 'webpack-bundle-analyzer';
import WebpackAssetsManifest from 'webpack-assets-manifest';
import {RspackManifestPlugin} from 'rspack-manifest-plugin';
import ReactRefreshWebpackPlugin from '@pmmmwh/react-refresh-webpack-plugin';
import MomentTimezoneDataPlugin from 'moment-timezone-data-webpack-plugin';
import CircularDependencyPlugin from 'circular-dependency-plugin';
import type {sentryWebpackPlugin} from '@sentry/webpack-plugin';
// TypeScript 5.6 does not know that modern Node.js can require synchronous ESM.
// @ts-ignore -- ts-jest uses CommonJS resolution while @rspack/core 2 is ESM.
import {CircularDependencyRspackPlugin, rspack} from '@rspack/core';
// @ts-ignore -- see the runtime import directly above.
import type * as Rspack from '@rspack/core';
import {generateAssetsManifest} from './rspack.js';
import {TsCheckerRspackPlugin} from 'ts-checker-rspack-plugin';
// TypeScript 5.6 does not know that modern Node.js can require synchronous ESM.
// @ts-ignore -- ts-jest uses CommonJS resolution while the Rspack plugin is ESM.
import {ReactRefreshRspackPlugin} from '@rspack/plugin-react-refresh';

import type TerserWebpackPlugin from 'terser-webpack-plugin';
import type * as Lightningcss from 'lightningcss';
import type CssMinimizerWebpackPlugin from 'css-minimizer-webpack-plugin';
import type * as Babel from '@babel/core';

import paths from '../paths.js';
import {babelPreset} from '../babel/index.js';
import type {
    Bundler,
    ExtendedPostCSSConfig,
    NormalizedClientBaseConfig,
    NormalizedClientConfig,
    NormalizedClientRspackConfig,
    NormalizedClientWebpackConfig,
    WebWorkerHandle,
} from '../models/index.js';
import type {Logger} from '../logger/index.js';
import {createProgressPlugin} from './progress-plugin.js';
import {getNormalizedWorkerOption, resolveTsConfigPathsToAlias} from './utils.js';
import {createS3UploadPlugins} from '../s3-upload/index.js';
import {logConfig} from '../logger/log-config.js';
import {resolveTypescript} from '../typescript/utils.js';
import {nodeExternals} from './node-externals.js';
import type {ForkTsCheckerWebpackPluginOptions} from 'fork-ts-checker-webpack-plugin/lib/plugin-options.js';
import type {moduleFederationPlugin} from '@module-federation/enhanced';
import {hasMFAssetsIsolation} from '../utils.js';
import {StatoscopePlugin} from './statoscope-plugin.js';
import {getByDependencyResolveOptions} from './resolve.js';
import {WorkerPublicPathPlugin} from './worker/worker-public-path-plugin.js';
import {
    createPublicPathFallbackPlugin,
    getFallbackRuntimeConfig,
} from './public-path-fallback-plugin.js';

const imagesSizeLimit = 2048;
const fontSizeLimit = 8192;
const require = createRequire(import.meta.url);

export interface HelperOptions {
    config: NormalizedClientConfig;
    logger?: Logger;
    isEnvDevelopment: boolean;
    isEnvProduction: boolean;
    configType: `${WebpackMode}`;
    buildDirectory: string;
    entriesDirectory: string;
    isSsr: boolean;
    configPath?: string;
    webWorkerHandle: WebWorkerHandle;
}

export const enum WebpackMode {
    Prod = 'production',
    Dev = 'development',
}

type ClientFactoryOptions<B extends Bundler> = {
    webpackMode: WebpackMode;
    config: NormalizedClientBaseConfig &
        (B extends 'webpack' ? NormalizedClientWebpackConfig : NormalizedClientRspackConfig);
    logger?: Logger;
    isSsr?: boolean;
    configPath?: string;
};

function getHelperOptions<T extends Bundler>({
    webpackMode,
    config,
    logger,
    isSsr = false,
    configPath,
}: ClientFactoryOptions<T>): HelperOptions {
    const isEnvDevelopment = webpackMode === WebpackMode.Dev;
    const isEnvProduction = webpackMode === WebpackMode.Prod;

    let buildDirectory = config.outputPath || (isSsr ? paths.appSsrBuild : paths.appBuild);

    if (hasMFAssetsIsolation(config.moduleFederation)) {
        buildDirectory = path.resolve(buildDirectory, config.moduleFederation.name);
    }

    return {
        config,
        logger,
        isEnvDevelopment,
        isEnvProduction,
        configType: webpackMode,
        buildDirectory,
        entriesDirectory: isSsr ? paths.appSsrEntry : paths.appEntry,
        isSsr,
        configPath,
        webWorkerHandle: getNormalizedWorkerOption(config),
    };
}

function configureExternals({config, isSsr}: HelperOptions) {
    let externals = config.externals;
    if (isSsr) {
        externals =
            config.ssr?.noExternal === true
                ? undefined
                : nodeExternals({
                      noExternal: config.ssr?.noExternal,
                      module: config.ssr?.moduleType === 'esm',
                  });
    }

    return externals;
}

function configureWebpackCache(options: HelperOptions): webpack.Configuration['cache'] {
    const {config} = options;

    let cache = config.cache;

    if (typeof cache === 'object' && cache.type === 'filesystem') {
        cache = {
            ...cache,
            buildDependencies: getCacheBuildDependencies(options),
        };

        if (config.moduleFederation) {
            cache = {
                name: config.moduleFederation.name,
                version: config.moduleFederation.version,
                ...cache,
            };
        }
    }

    return cache;
}

export async function webpackConfigFactory(
    options: ClientFactoryOptions<'webpack'>,
): Promise<webpack.Configuration> {
    const {config} = options;
    const helperOptions = getHelperOptions(options);
    const {isSsr, isEnvProduction} = helperOptions;

    let webpackConfig: webpack.Configuration = {
        mode: isEnvProduction ? 'production' : 'development',
        context: paths.app,
        bail: isEnvProduction,
        target: isSsr ? 'node' : undefined,
        devtool: configureDevTool(helperOptions),
        entry: configureEntry(helperOptions),
        output: configureOutput(helperOptions),
        resolve: configureResolve(helperOptions),
        module: {
            rules: await configureModuleRules(helperOptions),
        },
        plugins: configureWebpackPlugins(helperOptions),
        optimization: configureOptimization(helperOptions),
        externals: configureExternals(helperOptions),
        node: config.node,
        watchOptions: configureWatchOptions(helperOptions),
        ignoreWarnings: [/Failed to parse source map/],
        infrastructureLogging: config.verbose
            ? {
                  colors: true,
                  level: 'verbose',
              }
            : undefined,

        experiments: configureExperiments(helperOptions),
        snapshot: {
            managedPaths: config.watchOptions?.watchPackages ? [] : undefined,
        },
        cache: configureWebpackCache(helperOptions),
    };

    webpackConfig = await config.webpack(webpackConfig, {
        configType: isEnvProduction ? 'production' : 'development',
        isSsr,
    });

    if (config.debugWebpack) {
        logConfig('Preview webpack config', webpackConfig);
    }

    return webpackConfig;
}

export async function rspackConfigFactory(
    options: ClientFactoryOptions<'rspack'>,
): Promise<Rspack.Configuration> {
    const {config} = options;
    const helperOptions = getHelperOptions(options);
    const {isSsr, isEnvProduction, isEnvDevelopment} = helperOptions;

    // Cache is required for lazy compilation
    const cache = Boolean(config.cache) || (isEnvDevelopment && Boolean(config.lazyCompilation));

    let rspackConfig: Rspack.Configuration = {
        mode: isEnvProduction ? 'production' : 'development',
        context: paths.app,
        bail: isEnvProduction,
        target: isSsr ? 'node' : undefined,
        devtool: configureDevTool(helperOptions),
        entry: configureEntry(helperOptions),
        output: configureOutput(helperOptions),
        resolve: configureResolve(helperOptions),
        module: {
            rules: (await configureModuleRules(helperOptions)) as Rspack.RuleSetRule[],
        },
        plugins: configureRspackPlugins(helperOptions),
        optimization: configureRspackOptimization(helperOptions),
        externals: configureExternals(helperOptions) as Rspack.Configuration['externals'],
        node: config.node,
        watchOptions: configureWatchOptions(helperOptions),
        ignoreWarnings: [/Failed to parse source map/],
        infrastructureLogging: config.verbose
            ? {
                  colors: true,
                  level: 'verbose',
              }
            : undefined,

        lazyCompilation: configureRspackLazyCompilation(helperOptions),
        cache: configureRspackCache(helperOptions, cache),
    };

    rspackConfig = await config.rspack(rspackConfig, {
        configType: isEnvProduction ? 'production' : 'development',
        isSsr,
    });

    if (config.debugWebpack) {
        logConfig('Preview rspack config', rspackConfig);
    }

    return rspackConfig;
}

export async function configureModuleRules(
    helperOptions: HelperOptions,
    additionalRules: NonNullable<webpack.RuleSetRule['oneOf']> = [],
) {
    const jsLoader = await createJavaScriptLoader(helperOptions);

    return [
        ...createSourceMapRules(helperOptions),
        {
            oneOf: [
                await createWorkerRule(helperOptions),
                createJavaScriptRule(helperOptions, jsLoader),
                createStylesRule(helperOptions),
                createSassStylesRule(helperOptions),
                createIconsRule(helperOptions), // workaround for https://github.com/webpack/webpack/issues/9309
                createIconsRule(helperOptions, jsLoader),
                ...createAssetsRules(helperOptions),
                ...additionalRules,
                ...createFallbackRules(helperOptions),
            ],
        },
    ];
}

function configureDevTool({isEnvProduction, config}: HelperOptions) {
    let format: Rspack.Configuration['devtool'] = 'cheap-module-source-map';
    if (isEnvProduction) {
        format = config.hiddenSourceMap ? 'hidden-source-map' : 'source-map';
    }

    return config.disableSourceMapGeneration ? false : format;
}

function configureWatchOptions({config}: HelperOptions): webpack.Configuration['watchOptions'] {
    const watchOptions = {
        ...config.watchOptions,
        followSymlinks:
            (config.watchOptions?.followSymlinks ??
            (!config.symlinks && config.watchOptions?.watchPackages))
                ? true
                : undefined,
    };

    delete watchOptions.watchPackages;

    return watchOptions;
}

function getCacheBuildDependencies({config, configPath}: HelperOptions) {
    const buildDependencies: Record<string, string[]> = {};

    const dependenciesGroups: Record<string, string[]> = {
        appBuilderConfig: configPath ? [configPath] : [],
        packageJson: [
            path.join(paths.app, 'package.json'),
            path.join(paths.app, 'package-lock.json'),
            path.join(paths.app, 'pnpm-lock.yaml'),
        ],
        tsconfig: [
            path.join(paths.app, 'tsconfig.json'),
            path.join(paths.appClient, 'tsconfig.json'),
        ],
    };

    for (const [group, filePaths] of Object.entries(dependenciesGroups)) {
        for (const filePath of filePaths) {
            if (fs.existsSync(filePath)) {
                buildDependencies[group] = [...(buildDependencies[group] || []), filePath];
            }
        }
    }

    const userBuildDependencies =
        typeof config.cache === 'object' && config.cache.type === 'filesystem'
            ? config.cache.buildDependencies
            : {};

    return {
        ...buildDependencies,
        ...userBuildDependencies,
    };
}

function configureExperiments({
    config,
    isEnvProduction,
    isSsr,
}: HelperOptions): webpack.Configuration['experiments'] {
    if (isSsr) {
        return config.ssr?.moduleType === 'esm' ? {outputModule: true} : undefined;
    }

    if (isEnvProduction) {
        return undefined;
    }

    let lazyCompilation;
    let port;
    let entries;

    if (config.lazyCompilation) {
        if (typeof config.lazyCompilation === 'object') {
            port = config.lazyCompilation.port;
            entries = config.lazyCompilation.entries;
        }

        lazyCompilation = {
            backend: {
                client: require.resolve('./lazy-client.js'),
                ...(port
                    ? {
                          listen: {
                              port,
                          },
                      }
                    : {}),
            },
            entries,
        };
    }

    return {
        lazyCompilation,
    };
}

function configureRspackLazyCompilation(
    options: HelperOptions,
): Rspack.Configuration['lazyCompilation'] {
    const {config, isSsr, isEnvProduction} = options;

    if (isSsr || isEnvProduction) {
        return undefined;
    }

    let lazyCompilation: Rspack.LazyCompilationOptions | undefined;

    if (config.lazyCompilation) {
        lazyCompilation = {
            // Lazy compilation works without problems only with lazy imports
            // See https://github.com/web-infra-dev/rspack/issues/8503
            entries: false,
            imports: true,
            prefix: '/build/lazy-',
            test: config.lazyCompilation?.test ?? undefined,
        };
    }

    return lazyCompilation;
}

function configureRspackCache(
    options: HelperOptions,
    enabled: boolean,
): Rspack.Configuration['cache'] {
    if (!enabled) {
        return false;
    }

    const {config} = options;
    const filesystemCacheOptions =
        typeof config.cache === 'object' && config.cache.type === 'filesystem'
            ? config.cache
            : undefined;
    const cacheVersion = [
        config.moduleFederation?.name || filesystemCacheOptions?.name,
        config.moduleFederation?.version || filesystemCacheOptions?.version,
    ]
        .filter(Boolean)
        .join('-');

    return {
        version: cacheVersion || undefined,
        type: 'persistent',
        snapshot: {
            managedPaths: config.watchOptions?.watchPackages ? [] : undefined,
        },
        storage: {
            type: 'filesystem',
            directory: filesystemCacheOptions?.cacheDirectory,
        },
        buildDependencies: Object.values(getCacheBuildDependencies(options)).flat(),
    };
}

export function configureResolve({isEnvProduction, config}: HelperOptions) {
    const alias: Record<string, string> = {...config.alias};

    for (const [key, value] of Object.entries(alias)) {
        alias[key] = path.resolve(paths.app, value);
    }

    if (isEnvProduction && config.reactProfiling) {
        alias['react-dom$'] = 'react-dom/profiling';
        alias['scheduler/tracing'] = 'scheduler/tracing-profiling';
    }

    const {aliases, modules = []} = resolveTsConfigPathsToAlias(paths.appClient);
    return {
        alias: {
            ...aliases,
            ...alias,
        },
        modules: ['node_modules', ...modules, ...(config.modules || [])],
        extensions: ['.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx', '.json'],
        symlinks: config.symlinks,
        fallback: config.fallback,
        byDependency: getByDependencyResolveOptions(config.bundler),
    } satisfies webpack.ResolveOptions;
}

function getRuntimeEntries({config, isSsr}: HelperOptions) {
    const runtimeEntries =
        !isSsr && config.publicPathFallbacks.length ? [] : [require.resolve('./public-path.js')];

    return runtimeEntries;
}

function createEntryArray(entry: string | string[], runtimeEntries: string[]) {
    if (typeof entry === 'string') {
        return [...runtimeEntries, entry];
    }

    return [...runtimeEntries, ...entry];
}

function addEntry(entry: Record<string, string[]>, file: string, runtimeEntries: string[]) {
    return {
        ...entry,
        [path.parse(file).name]: createEntryArray(file, runtimeEntries),
    };
}

function configureEntry(options: HelperOptions) {
    const {config, entriesDirectory} = options;
    const runtimeEntries = getRuntimeEntries(options);

    if (typeof config.entry === 'string' || Array.isArray(config.entry)) {
        return createEntryArray(config.entry, runtimeEntries);
    }

    if (typeof config.entry === 'object') {
        return Object.entries(config.entry).reduce<Record<string, string[]>>(
            (acc, [key, value]) => ({
                ...acc,
                [key]: createEntryArray(value, runtimeEntries),
            }),
            {},
        );
    }

    let entryFiles = fs.readdirSync(entriesDirectory).filter((file) => /\.[jt]sx?$/.test(file));

    if (config.moduleFederation) {
        const {name, remotes, originalRemotes} = config.moduleFederation;
        const entryFile = entryFiles.find((item) => path.parse(item).name === name);

        if (!entryFile) {
            throw new Error(`Entry "${name}" not found`);
        }

        const remoteNames: string[] | undefined =
            remotes || (originalRemotes && Object.keys(originalRemotes)) || undefined;

        // If remotes are empty, it means that we are a remote
        if (!remoteNames || remoteNames.length === 0) {
            return path.resolve(entriesDirectory, entryFile);
        }

        entryFiles = entryFiles.filter((file) => {
            const fileName = path.parse(file).name;
            return (
                // Ignore bootstrap file for module federation host
                fileName !== `${name}-bootstrap` &&
                remoteNames.every(
                    // Ignore bootstrap and entry files for module federation remotes
                    (remote) => remote !== fileName && `${remote}-bootstrap` !== fileName,
                )
            );
        });
    }

    if (Array.isArray(config.entryFilter) && config.entryFilter.length) {
        entryFiles = entryFiles.filter((file) =>
            config.entryFilter?.includes(path.parse(file).name),
        );
    }

    if (!entryFiles.length) {
        throw new Error('No entries were found after applying entry filter');
    }

    return entryFiles.reduce<Record<string, string[]>>(
        (acc, file) => addEntry(acc, path.resolve(entriesDirectory, file), runtimeEntries),
        {},
    );
}

function getFileNames({isEnvProduction, isSsr, config}: HelperOptions) {
    const useHash = isEnvProduction && !config.analyzeBundle;
    let ext = 'js';
    if (isSsr) {
        ext = config.ssr?.moduleType === 'esm' ? 'mjs' : 'cjs';
    }
    return {
        filename: useHash ? `js/[name].[contenthash:8].${ext}` : `js/[name].${ext}`,
        chunkFilename: useHash ? 'js/[name].[contenthash:8].chunk.js' : 'js/[name].chunk.js',
    };
}

function configureOutput(options: HelperOptions) {
    let ssrOptions, moduleFederationOptions;
    if (options.isSsr) {
        ssrOptions = {
            library: {type: options.config.ssr?.moduleType === 'esm' ? 'module' : 'commonjs2'},
            chunkFormat: false,
            module:
                options.config.bundler === 'rspack' && options.config.ssr?.moduleType === 'esm'
                    ? true
                    : undefined,
        } satisfies NonNullable<webpack.Configuration['output']>;
    }
    if (options.config.moduleFederation) {
        moduleFederationOptions = {
            publicPath: 'auto',
            uniqueName: options.config.moduleFederation.name,
        } satisfies NonNullable<webpack.Configuration['output']>;
    }
    return {
        ...getFileNames(options),
        path: options.buildDirectory,
        pathinfo: options.isEnvDevelopment,
        ...ssrOptions,
        ...moduleFederationOptions,
    } satisfies NonNullable<webpack.Configuration['output']>;
}

async function createJavaScriptLoader({
    isEnvProduction,
    isEnvDevelopment,
    configType,
    config,
    isSsr,
}: HelperOptions): Promise<webpack.RuleSetUseItem[]> {
    if (config.javaScriptLoader === 'swc') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const plugins: Array<[string, Record<string, any>]> = [];

        if (config.bundler !== 'rspack' && !isSsr && isEnvProduction) {
            plugins.push([
                require.resolve('@swc/plugin-transform-imports'),
                {
                    lodash: {transform: 'lodash/{{member}}'},
                },
            ]);
        }

        const swcConfig = await config.swc(
            {
                module: {
                    type: 'es6',
                },
                env: {
                    targets: isSsr ? {node: process.versions.node} : require('browserslist')(),
                    mode: 'usage',
                    coreJs: '3.44',
                    bugfixes: true,
                    shippedProposals: true,
                },
                isModule: 'unknown',
                jsc: {
                    parser: {
                        syntax: 'typescript',
                        tsx: true,
                    },
                    transform: {
                        react: {
                            runtime: 'automatic',
                            development: isEnvDevelopment,
                            refresh: !isSsr && isEnvDevelopment && config.reactRefresh !== false,
                            useBuiltins: true,
                        },
                        optimizer: isEnvProduction
                            ? {
                                  simplify: true,
                                  jsonify: {minCost: 1024},
                              }
                            : undefined,
                    },
                    assumptions: {
                        privateFieldsAsProperties: true,
                        setPublicClassFields: true,
                    },
                    experimental: {plugins},
                },
                sourceMaps: !config.disableSourceMapGeneration,
            },
            {configType, isSsr},
        );

        if (config.bundler === 'rspack') {
            const rspackSwcConfig: Rspack.SwcLoaderOptions = {
                ...swcConfig,
                isModule: swcConfig.isModule === 'commonjs' ? false : swcConfig.isModule,
            };

            if (!isSsr && isEnvProduction) {
                rspackSwcConfig.rspackExperiments = {
                    import: [
                        {
                            libraryName: 'lodash',
                            customName: 'lodash/{{member}}',
                        },
                    ],
                };
            }

            const swcLoader: webpack.RuleSetUseItem = {
                loader: 'builtin:swc-loader',
                options: rspackSwcConfig,
            };

            return config.reactCompiler
                ? [swcLoader, createReactCompilerBabelLoader(config)]
                : [swcLoader];
        }

        const swcLoader: webpack.RuleSetUseItem = {
            loader: require.resolve('swc-loader'),
            options: swcConfig,
        };

        return config.reactCompiler
            ? [swcLoader, createReactCompilerBabelLoader(config)]
            : [swcLoader];
    }

    const plugins: Babel.PluginItem[] = [];

    if (config.reactCompiler) {
        plugins.push(getReactCompilerPlugin(config.reactCompiler));
    }

    if (!isSsr) {
        if (isEnvDevelopment && config.reactRefresh !== false) {
            plugins.push([
                require.resolve('react-refresh/babel'),
                config.devServer?.webSocketPath
                    ? {
                          overlay: {
                              sockPath: config.devServer.webSocketPath,
                          },
                      }
                    : undefined,
            ]);
        }

        if (isEnvProduction) {
            plugins.push([
                require.resolve('babel-plugin-import'),
                {libraryName: 'lodash', libraryDirectory: '', camel2DashComponentName: false},
            ]);
        }
    }

    const babelTransformOptions = await config.babel(
        {
            presets: [babelPreset({isSsr})],
            plugins,
        },
        {configType, isSsr},
    );

    return [
        {
            loader: require.resolve('babel-loader'),
            options: {
                sourceType: 'unambiguous',
                ...babelTransformOptions,
                babelrc: false,
                configFile: false,
                compact: isEnvProduction,
                sourceMaps: !config.disableSourceMapGeneration,
                cacheCompression: isEnvProduction,
                cacheDirectory: config.babelCacheDirectory ? config.babelCacheDirectory : true,
            },
        },
    ];
}

function getReactCompilerPlugin(
    reactCompiler: NormalizedClientConfig['reactCompiler'],
): Babel.PluginItem {
    return [
        require.resolve('babel-plugin-react-compiler'),
        typeof reactCompiler === 'object' ? reactCompiler : {},
    ];
}

function createReactCompilerBabelLoader(config: NormalizedClientConfig): webpack.RuleSetUseItem {
    return {
        loader: require.resolve('babel-loader'),
        options: {
            plugins: [
                getReactCompilerPlugin(config.reactCompiler),
                require.resolve('@babel/plugin-syntax-jsx'),
                [
                    require.resolve('@babel/plugin-syntax-typescript'),
                    {isTSX: true, allExtensions: true},
                ],
            ],
            babelrc: false,
            configFile: false,
            sourceType: 'unambiguous',
            cacheDirectory: true,
            cacheCompression: false,
        },
    };
}

function createJavaScriptRule(
    {config, isEnvProduction}: HelperOptions,
    jsLoader: webpack.RuleSetUseItem[],
): webpack.RuleSetRule {
    const include = [
        paths.appClient,
        ...(config.monaco && isEnvProduction
            ? [path.resolve(paths.appNodeModules, 'monaco-editor/esm/vs')]
            : []),
        ...(config.includes || []),
    ];

    return {
        test: [/\.[jt]sx?$/, /\.[cm]js$/],
        include,
        use: jsLoader,
    };
}

function createSourceMapRules({config}: HelperOptions): webpack.RuleSetRule[] {
    if (!config.disableSourceMapGeneration) {
        if (config.bundler === 'rspack') {
            return [
                {
                    test: [/\.jsx?$/, /\.[cm]js$/],
                    include: /node_modules/,
                    extractSourceMap: true,
                } as webpack.RuleSetRule & {extractSourceMap: true},
            ];
        }

        return [
            {
                test: [/\.jsx?$/, /\.[cm]js$/],
                enforce: 'pre',
                include: /node_modules/,
                use: require.resolve('source-map-loader'),
            },
        ];
    }

    return [];
}

async function createWorkerRule(options: HelperOptions): Promise<webpack.RuleSetRule> {
    const ruleset: webpack.RuleSetUse = [];

    switch (options.webWorkerHandle) {
        case 'loader':
            ruleset.push({
                loader: require.resolve('worker-rspack-loader'),
                // currently workers located on cdn are not working properly, so we are enforcing loading workers from
                // service instead
                options: {
                    inline: 'no-fallback',
                },
            });
            break;
        case 'cdn-compat':
            ruleset.push({
                loader: require.resolve('./worker/worker-loader.js'),
            });
            break;
        case 'none':
            break;
    }

    return {
        test: /\.worker\.[jt]sx?$/,
        exclude: /node_modules/,
        use: [...ruleset, ...(await createJavaScriptLoader(options))],
    };
}

function createSassStylesRule(options: HelperOptions): webpack.RuleSetRule {
    const loaders = getCssLoaders(options, [
        {
            loader: require.resolve('resolve-url-loader'),
            options: {
                sourceMap: !options.config.disableSourceMapGeneration,
            },
        },
        {
            loader: require.resolve('sass-loader'),
            options: {
                sourceMap: true, // must be always true for work with resolve-url-loader
                sassOptions: {
                    loadPaths: [paths.appClient],
                },
            },
        },
    ]);

    return {
        test: /\.scss$/,
        sideEffects: options.isEnvProduction ? true : undefined,
        use: loaders,
    };
}

function createStylesRule(options: HelperOptions): webpack.RuleSetRule {
    const loaders = getCssLoaders(options);
    return {
        test: /\.css$/,
        sideEffects: options.isEnvProduction ? true : undefined,
        use: loaders,
    };
}

function getCssLoaders(
    {isEnvDevelopment, isEnvProduction, config, isSsr}: HelperOptions,
    additionalRules?: webpack.RuleSetUseItem[],
) {
    const isRspack = config.bundler === 'rspack';
    const loaders: webpack.RuleSetUseItem[] = [];

    if (!config.transformCssWithLightningCss) {
        const postcssPlugins: Array<[string, Record<string, any>]> = [
            [require.resolve('postcss-preset-env'), {enableClientSidePolyfills: false}],
        ];

        if (config.moduleFederation?.isolateStyles) {
            const {name, isolateStyles} = config.moduleFederation;

            postcssPlugins.push([
                require.resolve('postcss-prefix-selector'),
                {
                    prefix: isolateStyles.getPrefix(name),
                    transform: isolateStyles.prefixSelector,
                },
            ]);
        }

        let postCssLoaderOptions: ExtendedPostCSSConfig = {
            config: false,
            plugins: [...postcssPlugins],
        };

        if (typeof config.postCssLoaderOptions === 'function') {
            postCssLoaderOptions = config.postCssLoaderOptions(postCssLoaderOptions);
        }

        loaders.push({
            loader: require.resolve('postcss-loader'),
            options: {
                sourceMap: !config.disableSourceMapGeneration,
                postcssOptions: postCssLoaderOptions,
            },
        });
    }

    if (Array.isArray(additionalRules) && additionalRules.length > 0) {
        loaders.push(...additionalRules);
    }

    const importLoaders = loaders.length;
    loaders.unshift({
        loader: require.resolve('css-loader'),
        options: {
            ...config.cssLoaderConfig,
            importLoaders,
            modules:
                typeof config.cssLoaderConfig.modules === 'object'
                    ? {
                          ...config.cssLoaderConfig.modules,
                          exportOnlyLocals: isSsr,
                      }
                    : config.cssLoaderConfig.modules,
        },
    });

    if (isEnvProduction) {
        loaders.unshift({
            loader: isRspack ? rspack.CssExtractRspackPlugin.loader : MiniCSSExtractPlugin.loader,
            options: {emit: !isSsr},
        });
    }

    if (isEnvDevelopment) {
        if (isSsr || config.ssr) {
            loaders.unshift({
                loader: isRspack
                    ? rspack.CssExtractRspackPlugin.loader
                    : MiniCSSExtractPlugin.loader,
                options: {emit: !isSsr},
            });
        } else {
            loaders.unshift({
                loader: require.resolve('style-loader'),
                options: {insert: require.resolve('./insert-style-tag.js')},
            });
        }
    }

    return loaders;
}

function createIconsRule(
    {isEnvProduction, config, isSsr}: HelperOptions,
    jsLoader?: webpack.RuleSetUseItem[],
): webpack.RuleSetRule {
    const iconIncludes = config.icons || [];
    return {
        // eslint-disable-next-line security/detect-unsafe-regex
        test: /\.svg(\?v=\d+\.\d+\.\d+)?$/,
        // we can't use one rule with issuer: /\.[jt]sx?$/ cause of https://github.com/webpack/webpack/issues/9309
        issuer: jsLoader ? undefined : /\.s?css$/,
        include: [
            /icons\/.*\.svg$/,
            // eslint-disable-next-line security/detect-non-literal-regexp
            ...iconIncludes.map((dir) => new RegExp(dir)),
        ],
        ...(jsLoader
            ? {
                  use: [
                      ...jsLoader,
                      {
                          loader: require.resolve('@svgr/webpack'),
                          options: {
                              babel: false,
                              dimensions: false,
                              ...config.svgr,
                              jsxRuntime: 'automatic',
                          },
                      },
                  ],
              }
            : {
                  type: 'asset',
                  parser: {
                      dataUrlCondition: {
                          maxSize: imagesSizeLimit,
                      },
                  },
                  generator: {
                      filename: 'assets/images/[name].[contenthash:8][ext]',
                      publicPath: isEnvProduction ? '../' : undefined,
                      emit: !isSsr,
                  },
              }),
    };
}

function createAssetsRules({isEnvProduction, config, isSsr}: HelperOptions): webpack.RuleSetRule[] {
    const imagesRule = {
        test: /\.(ico|bmp|gif|jpe?g|png|svg)$/,
        include: [paths.appClient, ...(config.images || [])],
        type: 'asset',
        parser: {
            dataUrlCondition: {
                maxSize: imagesSizeLimit,
            },
        },
        generator: {
            filename: 'assets/images/[name].[contenthash:8][ext]',
            emit: !isSsr,
        },
    };
    const fontsRule = {
        test: /\.(ttf|eot|woff2?)$/,
        include: [paths.appClient],
        type: 'asset',
        parser: {
            dataUrlCondition: {
                maxSize: fontSizeLimit,
            },
        },
        generator: {
            filename: 'assets/fonts/[name].[contenthash:8][ext]',
            emit: !isSsr,
        },
    };

    const rules: webpack.RuleSetRule[] = [imagesRule, fontsRule];

    if (isEnvProduction) {
        // with dynamic public path, imports from css files will look for assets in 'css/assets' directory
        // we are enforcing loading them from 'assets'
        rules.unshift(
            {
                test: /\.(ico|bmp|gif|jpe?g|png|svg)$/,
                issuer: /\.s?css$/,
                include: [paths.appClient, ...(config.images || [])],
                type: 'asset',
                parser: {
                    dataUrlCondition: {
                        maxSize: imagesSizeLimit,
                    },
                },
                generator: {
                    filename: 'assets/images/[name].[contenthash:8][ext]',
                    publicPath: '../',
                    emit: !isSsr,
                },
            },
            {
                test: /\.(ttf|eot|woff2?)$/,
                issuer: /\.s?css$/,
                include: [paths.appClient],
                type: 'asset',
                parser: {
                    dataUrlCondition: {
                        maxSize: fontSizeLimit,
                    },
                },
                generator: {
                    filename: 'assets/fonts/[name].[contenthash:8][ext]',
                    publicPath: '../',
                    emit: !isSsr,
                },
            },
        );
    }

    return rules;
}

function createFallbackRules({isEnvProduction, isSsr}: HelperOptions) {
    const rules: webpack.RuleSetRule[] = [
        {
            type: 'asset/resource',
            generator: {
                filename: 'assets/[name].[contenthash:8][ext]',
                emit: !isSsr,
            },
            exclude: [/\.[jt]sx?$/, /\.json$/, /\.[cm]js$/, /\.ejs$/],
        },
    ];

    if (isEnvProduction) {
        // with dynamic public path, imports from css files will look for assets in 'css/assets' directory
        // we are enforcing loading them from 'assets'
        rules.unshift({
            test: /\.(ttf|eot|woff2?|bmp|gif|jpe?g|png|svg)$/,
            issuer: /\.s?css$/,
            type: 'asset/resource',
            generator: {
                filename: 'assets/[name].[contenthash:8][ext]',
                publicPath: '../',
                emit: !isSsr,
            },
        });
    }

    return rules;
}

function createMomentTimezoneDataPlugin(options: NormalizedClientConfig['momentTz'] = {}) {
    const currentYear = new Date().getFullYear();
    // By default get data for current year only
    // https://momentjs.com/timezone/docs/#/use-it/webpack/
    const startYear = options.startYear ?? currentYear;
    const endYear = options.endYear ?? currentYear;

    return new MomentTimezoneDataPlugin({...options, startYear, endYear});
}

function getDefinitions({config, isSsr}: HelperOptions) {
    return {
        'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV),
        'process.env.IS_SSR': JSON.stringify(isSsr),
        'process.env.PUBLIC_PATH': JSON.stringify(config.browserPublicPath),
        __PUBLIC_PATH_FALLBACK_CONFIG__: JSON.stringify(getFallbackRuntimeConfig(config)),
        ...config.definitions,
    };
}

type ContextReplacement = {
    resourceRegExp: RegExp;
    newResource?: any;
};

function getContextReplacements({config, isSsr}: HelperOptions): ContextReplacement[] {
    const contextReplacement = config.contextReplacement || {};

    if (isSsr) {
        return [];
    }

    const replacements = [
        {
            resourceRegExp: /moment[\\/]locale$/, // eslint-disable-next-line security/detect-non-literal-regexp
            newResource: new RegExp(`^\\./(${(contextReplacement.locale || ['ru']).join('|')})$`),
        },
        {
            resourceRegExp: /dayjs[\\/]locale$/,
            // eslint-disable-next-line security/detect-non-literal-regexp
            newResource: new RegExp(
                `^\\./(${(contextReplacement.locale || ['ru']).join('|')})\\.js$`,
            ),
        },
    ];

    if (contextReplacement['highlight.js']) {
        replacements.push({
            resourceRegExp: /highlight\.js[\\/]lib[\\/]languages$/,
            // eslint-disable-next-line security/detect-non-literal-regexp
            newResource: new RegExp(`^\\./(${contextReplacement['highlight.js'].join('|')})$`),
        });
    }

    return replacements;
}

function getForkTsCheckerOptions({
    config,
}: HelperOptions): ForkTsCheckerWebpackPluginOptions | undefined {
    return config.forkTsChecker === false
        ? undefined
        : {
              ...config.forkTsChecker,
              typescript: {
                  typescriptPath: resolveTypescript(),
                  configFile: path.resolve(paths.appClient, 'tsconfig.json'),
                  diagnosticOptions: {
                      syntactic: true,
                  },
                  mode: 'write-references',
                  ...config.forkTsChecker?.typescript,
              },
          };
}

function getCssExtractPluginOptions({isEnvProduction, config}: HelperOptions) {
    const useHash = isEnvProduction && !config.analyzeBundle;
    return {
        filename: useHash ? 'css/[name].[contenthash:8].css' : 'css/[name].css',
        chunkFilename: useHash ? 'css/[name].[contenthash:8].chunk.css' : 'css/[name].chunk.css',
        ignoreOrder: true,
    };
}

interface WebpackPlugins {
    DefinePlugin: typeof webpack.DefinePlugin;
    ContextReplacementPlugin: typeof webpack.ContextReplacementPlugin;
    ProvidePlugin: typeof webpack.ProvidePlugin;
    ProgressPlugin: ReturnType<typeof createProgressPlugin<typeof webpack.ProgressPlugin>>;
    ManifestPlugin: typeof WebpackManifestPlugin;
    TsCheckerPlugin: typeof ForkTsCheckerWebpackPlugin;
    CSSExtractPlugin: typeof MiniCSSExtractPlugin;
    RSDoctorPlugin: typeof import('@rsdoctor/webpack-plugin').RsdoctorWebpackPlugin;
    ModuleFederationPlugin: typeof import('@module-federation/enhanced/webpack').ModuleFederationPlugin;
}

interface RspackPlugins {
    DefinePlugin: typeof rspack.DefinePlugin;
    ContextReplacementPlugin: typeof rspack.ContextReplacementPlugin;
    ProvidePlugin: typeof rspack.ProvidePlugin;
    ProgressPlugin: ReturnType<typeof createProgressPlugin<typeof rspack.ProgressPlugin>>;
    ManifestPlugin: typeof RspackManifestPlugin;
    TsCheckerPlugin: typeof TsCheckerRspackPlugin;
    CSSExtractPlugin: typeof rspack.CssExtractRspackPlugin;
    RSDoctorPlugin: typeof import('@rsdoctor/rspack-plugin').RsdoctorRspackPlugin;
    ModuleFederationPlugin: typeof import('@module-federation/enhanced/rspack').ModuleFederationPlugin;
}

type BundlerPlugins<T extends 'rspack' | 'webpack'> = {
    rspack: RspackPlugins;
    webpack: WebpackPlugins;
}[T];

type Plugins<T extends 'rspack' | 'webpack'> = {
    rspack: NonNullable<Rspack.Configuration['plugins']>;
    webpack: NonNullable<webpack.Configuration['plugins']>;
}[T];

function configureCommonPlugins<T extends 'rspack' | 'webpack'>(
    options: HelperOptions,
    bundlerPlugins: BundlerPlugins<T>,
) {
    const {isEnvDevelopment, isEnvProduction, config, isSsr} = options;
    const excludeFromClean = config.excludeFromClean || [];

    const forkTsCheckerOptions = getForkTsCheckerOptions(options);

    const plugins: webpack.Configuration['plugins'] | Rspack.Configuration['plugins'] = [
        new CleanWebpackPlugin({
            verbose: config.verbose,
            cleanOnceBeforeBuildPatterns: [
                '**/*',
                ...(isEnvDevelopment ? ['!manifest.json'] : []),
                ...excludeFromClean,
            ],
        }),
        new bundlerPlugins.ManifestPlugin({
            writeToFileEmit: true,
            publicPath: '',
        }),
        new bundlerPlugins.DefinePlugin(getDefinitions(options)),
        ...(options.logger ? [new bundlerPlugins.ProgressPlugin({logger: options.logger})] : []),
        ...(forkTsCheckerOptions ? [new bundlerPlugins.TsCheckerPlugin(forkTsCheckerOptions)] : []),
    ];

    if (options.webWorkerHandle === 'cdn-compat') {
        plugins.push(new WorkerPublicPathPlugin());
    }

    if (!isSsr && (config.publicPathFallbacks.length > 0 || config.chunkRetry)) {
        plugins.push(createPublicPathFallbackPlugin(config));
    }

    if (config.detectCircularDependencies) {
        if (config.bundler === 'webpack') {
            let circularPluginOptions: CircularDependencyPlugin.Options = {
                exclude: /node_modules/,
                allowAsyncCycles: true,
            };
            if (typeof config.detectCircularDependencies === 'object') {
                circularPluginOptions = config.detectCircularDependencies;
            }
            plugins.push(new CircularDependencyPlugin(circularPluginOptions));
        } else {
            let circularPluginOptions: Rspack.CircularDependencyRspackPluginOptions = {
                exclude: /node_modules/,
            };
            if (typeof config.detectCircularDependencies === 'object') {
                circularPluginOptions = config.detectCircularDependencies;
            }
            plugins.push(new CircularDependencyRspackPlugin(circularPluginOptions));
        }
    }

    if (isEnvProduction || isSsr || config.ssr) {
        plugins.push(new bundlerPlugins.CSSExtractPlugin(getCssExtractPluginOptions(options)));
    }

    if (!isSsr) {
        const contextReplacements = getContextReplacements(options);

        contextReplacements.forEach(({resourceRegExp, newResource}) =>
            plugins.push(new bundlerPlugins.ContextReplacementPlugin(resourceRegExp, newResource)),
        );

        if (config.polyfill?.process) {
            plugins.push(
                new bundlerPlugins.ProvidePlugin({
                    process: require.resolve('process/browser.js'),
                }),
            );
        }

        if (config.monaco) {
            const MonacoEditorWebpackPlugin = require('monaco-editor-webpack-plugin');
            plugins.push(
                new MonacoEditorWebpackPlugin({
                    filename: isEnvProduction ? '[name].[hash:8].worker.js' : undefined,
                    ...config.monaco,
                    // When cdn-compat is enabled, don't override publicPath —
                    // let the plugin use __webpack_public_path__ (CDN URL at runtime).
                    // The plugin handles cross-origin via blob URL automatically.
                    publicPath:
                        config.webWorkerHandle === 'cdn-compat' ? undefined : config.publicPath,
                }),
            );
        }

        plugins.push(createMomentTimezoneDataPlugin(config.momentTz));

        if (config.moduleFederation) {
            const {
                name,
                version,
                disableManifest,
                remotes,
                originalRemotes,
                remotesRuntimeVersioning,
                isolateStyles: _isolateStyles, // Omit isolateStyles from restOptions
                isolateAssets: _isolateAssets, // Omit isolateAssets from restOptions
                runtimePlugins,
                ...restOptions
            } = config.moduleFederation;

            const enabledRemotes =
                (isEnvDevelopment && config.moduleFederation.enabledRemotes) || remotes;

            let actualRemotes = originalRemotes;

            if (!actualRemotes && remotes && enabledRemotes) {
                // Remove micro-frontend name from public path
                const mfNamePos = config.browserPublicPath.lastIndexOf(`${name}/`);
                const commonPublicPath =
                    mfNamePos === -1
                        ? config.browserPublicPath
                        : config.browserPublicPath.slice(0, mfNamePos);

                let remoteFile: string;

                if (disableManifest) {
                    if (remotesRuntimeVersioning) {
                        remoteFile = `entry-[version].js`;
                    } else {
                        remoteFile = 'entry.js';
                    }
                } else if (remotesRuntimeVersioning) {
                    remoteFile = `mf-manifest-[version].json`;
                } else {
                    remoteFile = 'mf-manifest.json';
                }

                actualRemotes = remotes.reduce<moduleFederationPlugin.RemotesObject>(
                    (acc, remote) => {
                        let remotePath: string | undefined;

                        // Use local paths when CDN is disabled, regardless of environment
                        if (!config.cdn) {
                            if (enabledRemotes.includes(remote)) {
                                // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                                remotePath = `${commonPublicPath}${remote}/${remoteFile.replace('[version]', version!)}`;
                            } else if (config.cdnPublicPath) {
                                remotePath = `${config.cdnPublicPath}${remote}/${remoteFile}`;
                            }
                        }

                        if (!remotePath) {
                            remotePath = `${commonPublicPath}${remote}/${remoteFile}`;
                        }

                        // eslint-disable-next-line no-param-reassign
                        acc[remote] = `${remote}@${remotePath}`;
                        return acc;
                    },
                    {},
                );
            }

            const actualRuntimePlugins = runtimePlugins?.slice() || [];

            if (remotesRuntimeVersioning) {
                actualRuntimePlugins.push(require.resolve('./runtime-versioning-plugin.js'));
            }

            if (!isSsr && config.publicPathFallbacks.length > 0) {
                actualRuntimePlugins.push(require.resolve('./federation-fallback-plugin.js'));
            }

            plugins.push(
                new bundlerPlugins.ModuleFederationPlugin({
                    name,
                    filename: version ? `entry-${version}.js` : 'entry.js',
                    manifest: disableManifest
                        ? undefined
                        : {
                              fileName: version
                                  ? `mf-manifest-${version}.json`
                                  : 'mf-manifest.json',
                          },
                    remotes: actualRemotes,
                    runtimePlugins: actualRuntimePlugins,
                    ...restOptions,
                }),
            );
        }
    }

    if (isEnvProduction) {
        if (config.analyzeBundle === 'true') {
            plugins.push(
                new BundleAnalyzerPlugin({
                    openAnalyzer: false,
                    analyzerMode: 'static',
                    reportFilename: 'stats.html',
                }),
            );
        }
        if (config.analyzeBundle === 'statoscope') {
            const {statsOptions: customStatsOptions, ...customStatoscopeConfig} =
                config.statoscopeConfig ?? {};

            plugins.push(
                new StatoscopePlugin({
                    saveReportTo: path.resolve(options.buildDirectory, 'report.html'),
                    saveStatsTo: path.resolve(options.buildDirectory, 'stats.json'),
                    open: false,
                    ...customStatoscopeConfig,
                    // Starting from rspack 2 these options are disabled by default: their
                    // `DEFAULTS` entries are `NORMAL_OFF`, i.e. they are only enabled when
                    // `all: true` is passed. In webpack and rspack 1.x they were enabled for
                    // `toJson()` implicitly. Without them `stats.json` contains no modules,
                    // chunks or assets and the Statoscope report is empty, so they must stay
                    // enabled even when a project provides its own `statsOptions`.
                    statsOptions: {
                        assets: true,
                        chunks: true,
                        modules: true,
                        chunkGroups: true,
                        entrypoints: true,
                        ...customStatsOptions,
                    },
                }),
            );
        }

        if (config.analyzeBundle === 'rsdoctor') {
            plugins.push(
                new bundlerPlugins.RSDoctorPlugin({
                    ...config.rsdoctorConfig,
                    output: {
                        mode: 'brief',
                        ...config.rsdoctorConfig?.output,
                    } as NonNullable<
                        NonNullable<NormalizedClientBaseConfig['rsdoctorConfig']>['output']
                    >,
                }),
            );
        }

        if (config.sentryConfig) {
            const sentryPlugin: typeof sentryWebpackPlugin =
                require('@sentry/webpack-plugin').sentryWebpackPlugin;
            plugins.push(sentryPlugin({...config.sentryConfig}));
        }
    }

    if (config.cdn) {
        plugins.push(...createS3UploadPlugins(config, options.logger));
    }

    return plugins as Plugins<T>;
}

function configureWebpackPlugins(options: HelperOptions): webpack.Configuration['plugins'] {
    const {isEnvDevelopment, isEnvProduction, config, isSsr} = options;

    const plugins: WebpackPlugins = {
        DefinePlugin: webpack.DefinePlugin,
        ContextReplacementPlugin: webpack.ContextReplacementPlugin,
        ProvidePlugin: webpack.ProvidePlugin,
        ProgressPlugin: createProgressPlugin(webpack.ProgressPlugin),
        ManifestPlugin: WebpackManifestPlugin,
        TsCheckerPlugin: ForkTsCheckerWebpackPlugin,
        CSSExtractPlugin: MiniCSSExtractPlugin,
        RSDoctorPlugin: require('@rsdoctor/webpack-plugin').RsdoctorWebpackPlugin,
        ModuleFederationPlugin: require('@module-federation/enhanced/webpack')
            .ModuleFederationPlugin,
    };

    const webpackPlugins: webpack.Configuration['plugins'] = [
        ...configureCommonPlugins<'webpack'>(options, plugins),
        new WebpackAssetsManifest(
            isEnvProduction
                ? {
                      entrypoints: true,
                      output: config.assetsManifestFile,
                  }
                : {
                      entrypoints: true,
                      writeToDisk: true,
                      output: path.resolve(options.buildDirectory, config.assetsManifestFile),
                  },
        ),
        ...(process.env.WEBPACK_PROFILE === 'true' ? [new webpack.debug.ProfilingPlugin()] : []),
    ];

    if (!isSsr && isEnvDevelopment && config.reactRefresh !== false) {
        const {webSocketPath = path.normalize(`/${config.publicPath}/sockjs-node`)} =
            config.devServer || {};

        const reactRefreshConfig = config.reactRefresh({
            overlay: {sockPath: webSocketPath},
            exclude: [/node_modules/, /\.worker\.[jt]sx?$/],
        });

        webpackPlugins.push(new ReactRefreshWebpackPlugin(reactRefreshConfig));
    }

    return webpackPlugins;
}

function configureRspackPlugins(options: HelperOptions): Rspack.Configuration['plugins'] {
    const {isEnvDevelopment, isEnvProduction, config, isSsr} = options;

    const plugins: RspackPlugins = {
        DefinePlugin: rspack.DefinePlugin,
        ContextReplacementPlugin: rspack.ContextReplacementPlugin,
        ProvidePlugin: rspack.ProvidePlugin,
        ProgressPlugin: createProgressPlugin(rspack.ProgressPlugin),
        ManifestPlugin: RspackManifestPlugin,
        TsCheckerPlugin: TsCheckerRspackPlugin,
        CSSExtractPlugin: rspack.CssExtractRspackPlugin,
        RSDoctorPlugin: require('@rsdoctor/rspack-plugin').RsdoctorRspackPlugin,
        ModuleFederationPlugin: require('@module-federation/enhanced/rspack')
            .ModuleFederationPlugin,
    };

    const rspackPlugins: Rspack.Configuration['plugins'] = [
        ...configureCommonPlugins(options, plugins),
        new RspackManifestPlugin({
            fileName: isEnvProduction
                ? config.assetsManifestFile
                : path.resolve(options.buildDirectory, config.assetsManifestFile),
            writeToFileEmit: true,
            useLegacyEmit: true,
            publicPath: '',
            generate: generateAssetsManifest,
        }),
    ];

    if (!isSsr && isEnvDevelopment && config.reactRefresh !== false) {
        const {overlay: _overlay, ...reactRefreshConfig} = config.reactRefresh({
            exclude: [/node_modules/, /\.worker\.[jt]sx?$/],
        });

        rspackPlugins.push(new ReactRefreshRspackPlugin(reactRefreshConfig));
    }

    return rspackPlugins;
}

function getOptimizationSplitChunks({config}: HelperOptions) {
    const configVendors = config.vendors ?? [];

    let vendorsList = [
        'react',
        'react-dom',
        'prop-types',
        'redux',
        'react-redux',
        '@reduxjs/toolkit',
        'lodash',
        'lodash-es',
        'moment',
        'bem-cn-lite',
        'axios',
    ];

    if (typeof configVendors === 'function') {
        vendorsList = configVendors(vendorsList);
    } else if (Array.isArray(configVendors)) {
        vendorsList = vendorsList.concat(configVendors);
    }

    const useVendorsList = vendorsList.length > 0;

    return {
        chunks: 'all',
        cacheGroups: {
            ...(useVendorsList
                ? {
                      defaultVendors: {
                          name: 'vendors',
                          // eslint-disable-next-line security/detect-non-literal-regexp
                          test: new RegExp(`([\\\\/])node_modules\\1(${vendorsList.join('|')})\\1`),
                          priority: Infinity,
                      },
                  }
                : undefined),
            css: {
                type: 'css/mini-extract',
                enforce: true,
                minChunks: 2,
                reuseExistingChunk: true,
            },
        },
    } as const;
}

type Optimization = NonNullable<webpack.Configuration['optimization']>;
export function configureOptimization(helperOptions: HelperOptions): Optimization {
    const {config, isSsr} = helperOptions;
    if (isSsr) {
        return {};
    }

    const optimization: Optimization = {
        splitChunks: getOptimizationSplitChunks(helperOptions),
        runtimeChunk: helperOptions.config.moduleFederation ? false : 'single',
        minimizer: [
            (compiler) => {
                // CssMinimizerWebpackPlugin works with MiniCSSExtractPlugin, so only relevant for production builds.
                // Lazy load the CssMinimizerPlugin plugin
                const CssMinimizerPlugin: typeof CssMinimizerWebpackPlugin = require('css-minimizer-webpack-plugin');

                if (config.transformCssWithLightningCss) {
                    const lightningCss = require('lightningcss');
                    const browserslist = require('browserslist');

                    new CssMinimizerPlugin<Partial<Lightningcss.BundleOptions<{}>>>({
                        minify: CssMinimizerPlugin.lightningCssMinify,
                        minimizerOptions: {
                            targets: lightningCss.browserslistToTargets(browserslist()),
                        },
                    }).apply(compiler);
                } else {
                    new CssMinimizerPlugin({
                        minimizerOptions: {
                            preset: [
                                'default',
                                {
                                    svgo: false,
                                },
                            ],
                        },
                    }).apply(compiler);
                }
            },
            (compiler) => {
                // Lazy load the Terser plugin
                const TerserPlugin: typeof TerserWebpackPlugin = require('terser-webpack-plugin');
                let terserOptions: TerserWebpackPlugin.TerserOptions = {
                    compress: {
                        passes: 2,
                    },
                    safari10: config.safari10,
                    mangle: !config.reactProfiling,
                };
                const {terser} = config;
                if (typeof terser === 'function') {
                    terserOptions = terser(terserOptions);
                }
                new TerserPlugin({
                    minify:
                        config.javaScriptLoader === 'swc'
                            ? TerserPlugin.swcMinify
                            : TerserPlugin.terserMinify,
                    terserOptions,
                }).apply(compiler);
            },
        ],
    };

    return optimization;
}

export function configureRspackOptimization(
    helperOptions: HelperOptions,
): NonNullable<Rspack.Configuration['optimization']> {
    const {config, isSsr} = helperOptions;
    if (isSsr) {
        return {};
    }

    let cssMinimizer: Rspack.Plugin;

    if (config.transformCssWithLightningCss) {
        let lightningCssMinifyOptions: Rspack.LightningCssMinimizerRspackPluginOptions = {
            minimizerOptions: {
                exclude: {
                    langSelectorList: true,
                    logicalProperties: true,
                },
            },
        };

        const {lightningCssMinimizerOptions} = config;

        if (typeof lightningCssMinimizerOptions === 'function') {
            lightningCssMinifyOptions = lightningCssMinimizerOptions(lightningCssMinifyOptions);
        }

        cssMinimizer = new rspack.LightningCssMinimizerRspackPlugin(lightningCssMinifyOptions);
    } else {
        const CssMinimizerPlugin: typeof CssMinimizerWebpackPlugin = require('css-minimizer-webpack-plugin');
        cssMinimizer = new CssMinimizerPlugin({
            minimizerOptions: {
                preset: [
                    'default',
                    {
                        svgo: false,
                    },
                ],
            },
        });
    }

    let swcMinifyOptions: Rspack.SwcJsMinimizerRspackPluginOptions = {
        minimizerOptions: {
            mangle: !config.reactProfiling,
            compress: {
                passes: 2,
            },
            format: {
                safari10: config.safari10,
            },
        },
    };

    const {swcMinimizerOptions} = config;

    if (typeof swcMinimizerOptions === 'function') {
        swcMinifyOptions = swcMinimizerOptions(swcMinifyOptions);
    }

    const optimization: Rspack.Configuration['optimization'] = {
        splitChunks: getOptimizationSplitChunks(helperOptions),
        runtimeChunk: helperOptions.config.moduleFederation ? false : 'single',
        minimizer: [new rspack.SwcJsMinimizerRspackPlugin(swcMinifyOptions), cssMinimizer],
    };

    return optimization;
}
