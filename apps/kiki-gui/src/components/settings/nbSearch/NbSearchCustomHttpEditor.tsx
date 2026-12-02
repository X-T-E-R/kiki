/**
 * Structured zero-code editor for `custom-http` provider options.
 * Reads and writes the instance's `optionsJson` directly so the raw JSON editor
 * and schema validation stay in exact sync.
 */

import { useMemo } from 'react';
import { useI18n } from '../../../i18n';
import { Toggle } from '../../controls';
import { SettingField } from '../fields';
import { SettingsSelect } from '../SettingsPrimitives';

type CustomHttpAuthMode = 'none' | 'bearer' | 'header' | 'query';
type HttpMethod = 'GET' | 'POST' | 'PUT';
type FetchResponseFormat = 'json' | 'text';

interface CustomHttpOptionsDraft {
  auth?:
    | { mode: 'none' }
    | { mode: 'bearer' }
    | { mode: 'header'; header_name: string; header_prefix?: string }
    | { mode: 'query'; query_param: string };
  allow_private_network?: boolean;
  follow_redirects?: boolean;
  headers?: Record<string, string>;
  search?: {
    method: HttpMethod;
    path?: string;
    url?: string;
    query?: Record<string, string | number | boolean>;
    body?: unknown;
    response: {
      results_path?: string;
      url_path: string | string[];
      title_path?: string | string[];
      snippet_path?: string | string[];
    };
  };
  fetch?: {
    method: HttpMethod;
    path?: string;
    url?: string;
    query?: Record<string, string | number | boolean>;
    body?: unknown;
    response_format?: FetchResponseFormat;
    response?: {
      content_path?: string | string[];
      title_path?: string | string[];
    };
  };
}

const INPUT_CLASS = 'w-full rounded-lg border border-hairline bg-paper px-3 py-1.5 font-mono text-[12px] text-ink outline-none transition-colors placeholder:font-sans placeholder:text-ink-faint focus:border-selected-ink disabled:cursor-not-allowed disabled:opacity-50';

function parseOptions(raw: string): CustomHttpOptionsDraft {
  if (raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as CustomHttpOptionsDraft;
    }
  } catch {
    // Keep empty structured view while raw JSON editor reports syntax error
  }
  return {};
}

function selectorText(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(', ');
  return '';
}

function parseJsonInput(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === '') return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export function NbSearchCustomHttpEditor({
  instanceId,
  optionsJson,
  disabled,
  onChangeOptionsJson,
}: {
  instanceId: string;
  optionsJson: string;
  disabled: boolean;
  onChangeOptionsJson: (nextJson: string) => void;
}) {
  const { t } = useI18n();
  const options = useMemo(() => parseOptions(optionsJson), [optionsJson]);
  const authMode: CustomHttpAuthMode = options.auth?.mode ?? 'none';

  const commit = (updater: (current: CustomHttpOptionsDraft) => CustomHttpOptionsDraft) => {
    const next = updater(parseOptions(optionsJson));
    const cleaned = Object.fromEntries(
      Object.entries(next).filter(([, value]) => value !== undefined),
    );
    onChangeOptionsJson(Object.keys(cleaned).length > 0 ? JSON.stringify(cleaned, null, 2) : '');
  };

  const setAuthMode = (mode: CustomHttpAuthMode) => {
    commit((current) => {
      const next: CustomHttpOptionsDraft = { ...current };
      if (mode === 'none') {
        next.auth = { mode: 'none' };
      } else if (mode === 'bearer') {
        next.auth = { mode: 'bearer' };
        delete next.follow_redirects;
      } else if (mode === 'header') {
        next.auth = {
          mode: 'header',
          header_name: current.auth?.mode === 'header' ? current.auth.header_name : 'X-API-Key',
          ...(current.auth?.mode === 'header' && current.auth.header_prefix !== undefined
            ? { header_prefix: current.auth.header_prefix }
            : {}),
        };
        delete next.follow_redirects;
      } else {
        next.auth = {
          mode: 'query',
          query_param: current.auth?.mode === 'query' ? current.auth.query_param : 'api_key',
        };
        delete next.follow_redirects;
      }
      return next;
    });
  };

  return (
    <div className="space-y-3 rounded-lg border border-hairline/80 bg-panel p-3" data-nb-search-custom-http-editor={instanceId}>
      <p className="text-[12px] font-medium text-ink">{t('st.nbSearch.customHttp.title')}</p>

      <SettingField label={t('st.nbSearch.customHttp.authMode')} layout="row">
        <SettingsSelect<CustomHttpAuthMode>
          ariaLabel={t('st.nbSearch.customHttp.authMode')}
          dataAttr="data-nb-search-custom-http-auth-mode"
          value={authMode}
          disabled={disabled}
          choices={[
            { value: 'none', label: t('st.nbSearch.customHttp.authModeNone') },
            { value: 'bearer', label: t('st.nbSearch.customHttp.authModeBearer') },
            { value: 'header', label: t('st.nbSearch.customHttp.authModeHeader') },
            { value: 'query', label: t('st.nbSearch.customHttp.authModeQuery') },
          ]}
          onChange={setAuthMode}
        />
      </SettingField>

      {options.auth?.mode === 'header' ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <SettingField layout="stack" label={t('st.nbSearch.customHttp.authHeaderName')} htmlFor={`${instanceId}-ch-header-name`}>
            <input
              id={`${instanceId}-ch-header-name`}
              className={INPUT_CLASS}
              value={options.auth.header_name}
              placeholder="X-API-Key"
              disabled={disabled}
              data-nb-search-custom-http-header-name
              onChange={(event) => {
                const headerName = event.target.value;
                commit((current) => ({
                  ...current,
                  auth: {
                    mode: 'header',
                    header_name: headerName,
                    ...(current.auth?.mode === 'header' && current.auth.header_prefix ? { header_prefix: current.auth.header_prefix } : {}),
                  },
                }));
              }}
            />
          </SettingField>
          <SettingField layout="stack" label={t('st.nbSearch.customHttp.authHeaderPrefix')} htmlFor={`${instanceId}-ch-header-prefix`}>
            <input
              id={`${instanceId}-ch-header-prefix`}
              className={INPUT_CLASS}
              value={options.auth.header_prefix ?? ''}
              placeholder="Bearer "
              disabled={disabled}
              data-nb-search-custom-http-header-prefix
              onChange={(event) => {
                const prefix = event.target.value;
                commit((current) => ({
                  ...current,
                  auth: {
                    mode: 'header',
                    header_name: current.auth?.mode === 'header' ? current.auth.header_name : 'X-API-Key',
                    ...(prefix === '' ? {} : { header_prefix: prefix }),
                  },
                }));
              }}
            />
          </SettingField>
        </div>
      ) : null}

      {options.auth?.mode === 'query' ? (
        <SettingField layout="stack" label={t('st.nbSearch.customHttp.authQueryParam')} htmlFor={`${instanceId}-ch-query-param`}>
          <input
            id={`${instanceId}-ch-query-param`}
            className={INPUT_CLASS}
            value={options.auth.query_param}
            placeholder="api_key"
            disabled={disabled}
            data-nb-search-custom-http-query-param
            onChange={(event) => {
              const queryParam = event.target.value;
              commit((current) => ({
                ...current,
                auth: { mode: 'query', query_param: queryParam },
              }));
            }}
          />
        </SettingField>
      ) : null}

      <div className="flex flex-wrap items-center gap-4">
        <span data-nb-search-custom-http-private-net>
          <Toggle
            label={t('st.nbSearch.customHttp.allowPrivateNetwork')}
            checked={options.allow_private_network === true}
            disabled={disabled}
            onChange={(checked) => {
              commit((current) => ({ ...current, allow_private_network: checked ? true : undefined }));
            }}
          />
        </span>
        {authMode === 'none' ? (
          <span data-nb-search-custom-http-follow-redirects>
            <Toggle
              label={t('st.nbSearch.customHttp.followRedirects')}
              checked={options.follow_redirects === true}
              disabled={disabled}
              onChange={(checked) => {
                commit((current) => ({ ...current, follow_redirects: checked ? true : undefined }));
              }}
            />
          </span>
        ) : null}
      </div>

      {/* Search endpoint configuration */}
      <div className="space-y-2 border-t border-hairline/60 pt-2.5">
        <span data-nb-search-custom-http-enable-search>
          <Toggle
            label={t('st.nbSearch.customHttp.enableSearch')}
            checked={options.search !== undefined}
            disabled={disabled}
            onChange={(checked) => {
              commit((current) => ({
                ...current,
                search: checked
                  ? (current.search ?? {
                      method: 'GET',
                      path: '/search',
                      query: { q: '{{query}}' },
                      response: { results_path: 'items', url_path: 'url', title_path: 'title', snippet_path: 'snippet' },
                    })
                  : undefined,
              }));
            }}
          />
        </span>

        {options.search !== undefined ? (
          <div className="space-y-2 pl-1">
            <p className="text-[11px] font-medium text-ink-soft">{t('st.nbSearch.customHttp.searchSection')}</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <SettingField label={t('st.nbSearch.customHttp.method')} layout="stack">
                <SettingsSelect<HttpMethod>
                  ariaLabel={t('st.nbSearch.customHttp.method')}
                  dataAttr="data-nb-search-custom-http-search-method"
                  value={options.search.method}
                  disabled={disabled}
                  choices={[
                    { value: 'GET', label: 'GET' },
                    { value: 'POST', label: 'POST' },
                    { value: 'PUT', label: 'PUT' },
                  ]}
                  onChange={(method) => {
                    commit((current) => ({
                      ...current,
                      search: current.search === undefined ? undefined : { ...current.search, method },
                    }));
                  }}
                />
              </SettingField>
              <div className="sm:col-span-2">
                <SettingField layout="stack" label={t('st.nbSearch.customHttp.path')} htmlFor={`${instanceId}-ch-search-path`}>
                  <input
                    id={`${instanceId}-ch-search-path`}
                    className={INPUT_CLASS}
                    value={options.search.path ?? ''}
                    placeholder="/search"
                    disabled={disabled}
                    data-nb-search-custom-http-search-path
                    onChange={(event) => {
                      const path = event.target.value;
                      commit((current) => ({
                        ...current,
                        search: current.search === undefined ? undefined : { ...current.search, path: path || undefined },
                      }));
                    }}
                  />
                </SettingField>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <SettingField layout="stack" label={t('st.nbSearch.customHttp.resultsPath')} htmlFor={`${instanceId}-ch-results-path`}>
                <input
                  id={`${instanceId}-ch-results-path`}
                  className={INPUT_CLASS}
                  value={options.search.response.results_path ?? ''}
                  placeholder="items"
                  disabled={disabled}
                  data-nb-search-custom-http-results-path
                  onChange={(event) => {
                    const resultsPath = event.target.value;
                    commit((current) => ({
                      ...current,
                      search: current.search === undefined
                        ? undefined
                        : { ...current.search, response: { ...current.search.response, results_path: resultsPath || undefined } },
                    }));
                  }}
                />
              </SettingField>
              <SettingField layout="stack" label={t('st.nbSearch.customHttp.urlPath')} htmlFor={`${instanceId}-ch-url-path`}>
                <input
                  id={`${instanceId}-ch-url-path`}
                  className={INPUT_CLASS}
                  value={selectorText(options.search.response.url_path)}
                  placeholder="url"
                  disabled={disabled}
                  data-nb-search-custom-http-url-path
                  onChange={(event) => {
                    const urlPath = event.target.value;
                    commit((current) => ({
                      ...current,
                      search: current.search === undefined
                        ? undefined
                        : { ...current.search, response: { ...current.search.response, url_path: urlPath } },
                    }));
                  }}
                />
              </SettingField>
              <SettingField layout="stack" label={t('st.nbSearch.customHttp.titlePath')} htmlFor={`${instanceId}-ch-title-path`}>
                <input
                  id={`${instanceId}-ch-title-path`}
                  className={INPUT_CLASS}
                  value={selectorText(options.search.response.title_path)}
                  placeholder="title"
                  disabled={disabled}
                  data-nb-search-custom-http-title-path
                  onChange={(event) => {
                    const titlePath = event.target.value;
                    commit((current) => ({
                      ...current,
                      search: current.search === undefined
                        ? undefined
                        : { ...current.search, response: { ...current.search.response, title_path: titlePath || undefined } },
                    }));
                  }}
                />
              </SettingField>
              <SettingField layout="stack" label={t('st.nbSearch.customHttp.snippetPath')} htmlFor={`${instanceId}-ch-snippet-path`}>
                <input
                  id={`${instanceId}-ch-snippet-path`}
                  className={INPUT_CLASS}
                  value={selectorText(options.search.response.snippet_path)}
                  placeholder="snippet"
                  disabled={disabled}
                  data-nb-search-custom-http-snippet-path
                  onChange={(event) => {
                    const snippetPath = event.target.value;
                    commit((current) => ({
                      ...current,
                      search: current.search === undefined
                        ? undefined
                        : { ...current.search, response: { ...current.search.response, snippet_path: snippetPath || undefined } },
                    }));
                  }}
                />
              </SettingField>
            </div>
            <SettingField layout="stack" label={t('st.nbSearch.customHttp.queryJson')} htmlFor={`${instanceId}-ch-search-query`}>
              <input
                id={`${instanceId}-ch-search-query`}
                className={INPUT_CLASS}
                defaultValue={options.search.query ? JSON.stringify(options.search.query) : ''}
                placeholder='{"q":"{{query}}"}'
                disabled={disabled}
                data-nb-search-custom-http-search-query
                onBlur={(event) => {
                  const parsed = parseJsonInput(event.target.value);
                  if (parsed !== undefined && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
                    commit((current) => ({
                      ...current,
                      search: current.search === undefined
                        ? undefined
                        : { ...current.search, query: parsed as Record<string, string | number | boolean> },
                    }));
                  } else if (event.target.value.trim() === '') {
                    commit((current) => ({
                      ...current,
                      search: current.search === undefined ? undefined : { ...current.search, query: undefined },
                    }));
                  }
                }}
              />
            </SettingField>
            {options.search.method !== 'GET' ? (
              <SettingField layout="stack" label={t('st.nbSearch.customHttp.bodyJson')} htmlFor={`${instanceId}-ch-search-body`}>
                <input
                  id={`${instanceId}-ch-search-body`}
                  className={INPUT_CLASS}
                  defaultValue={options.search.body !== undefined ? JSON.stringify(options.search.body) : ''}
                  placeholder='{"query":"{{query}}"}'
                  disabled={disabled}
                  data-nb-search-custom-http-search-body
                  onBlur={(event) => {
                    const parsed = parseJsonInput(event.target.value);
                    commit((current) => ({
                      ...current,
                      search: current.search === undefined ? undefined : { ...current.search, body: parsed },
                    }));
                  }}
                />
              </SettingField>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Fetch endpoint configuration */}
      <div className="space-y-2 border-t border-hairline/60 pt-2.5">
        <span data-nb-search-custom-http-enable-fetch>
          <Toggle
            label={t('st.nbSearch.customHttp.enableFetch')}
            checked={options.fetch !== undefined}
            disabled={disabled}
            onChange={(checked) => {
              commit((current) => ({
                ...current,
                fetch: checked
                  ? (current.fetch ?? {
                      method: 'POST',
                      path: '/fetch',
                      body: { url: '{{url}}' },
                      response_format: 'json',
                      response: { content_path: 'content', title_path: 'title' },
                    })
                  : undefined,
              }));
            }}
          />
        </span>

        {options.fetch !== undefined ? (
          <div className="space-y-2 pl-1">
            <p className="text-[11px] font-medium text-ink-soft">{t('st.nbSearch.customHttp.fetchSection')}</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <SettingField label={t('st.nbSearch.customHttp.method')} layout="stack">
                <SettingsSelect<HttpMethod>
                  ariaLabel={t('st.nbSearch.customHttp.method')}
                  dataAttr="data-nb-search-custom-http-fetch-method"
                  value={options.fetch.method}
                  disabled={disabled}
                  choices={[
                    { value: 'GET', label: 'GET' },
                    { value: 'POST', label: 'POST' },
                    { value: 'PUT', label: 'PUT' },
                  ]}
                  onChange={(method) => {
                    commit((current) => ({
                      ...current,
                      fetch: current.fetch === undefined ? undefined : { ...current.fetch, method },
                    }));
                  }}
                />
              </SettingField>
              <SettingField layout="stack" label={t('st.nbSearch.customHttp.path')} htmlFor={`${instanceId}-ch-fetch-path`}>
                <input
                  id={`${instanceId}-ch-fetch-path`}
                  className={INPUT_CLASS}
                  value={options.fetch.path ?? ''}
                  placeholder="/fetch"
                  disabled={disabled}
                  data-nb-search-custom-http-fetch-path
                  onChange={(event) => {
                    const path = event.target.value;
                    commit((current) => ({
                      ...current,
                      fetch: current.fetch === undefined ? undefined : { ...current.fetch, path: path || undefined },
                    }));
                  }}
                />
              </SettingField>
              <SettingField label={t('st.nbSearch.customHttp.responseFormat')} layout="stack">
                <SettingsSelect<FetchResponseFormat>
                  ariaLabel={t('st.nbSearch.customHttp.responseFormat')}
                  dataAttr="data-nb-search-custom-http-fetch-format"
                  value={options.fetch.response_format ?? 'json'}
                  disabled={disabled}
                  choices={[
                    { value: 'json', label: 'JSON' },
                    { value: 'text', label: 'Text' },
                  ]}
                  onChange={(responseFormat) => {
                    commit((current) => ({
                      ...current,
                      fetch: current.fetch === undefined ? undefined : { ...current.fetch, response_format: responseFormat },
                    }));
                  }}
                />
              </SettingField>
            </div>
            {(options.fetch.response_format ?? 'json') === 'json' ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <SettingField layout="stack" label={t('st.nbSearch.customHttp.contentPath')} htmlFor={`${instanceId}-ch-content-path`}>
                  <input
                    id={`${instanceId}-ch-content-path`}
                    className={INPUT_CLASS}
                    value={selectorText(options.fetch.response?.content_path)}
                    placeholder="content"
                    disabled={disabled}
                    data-nb-search-custom-http-content-path
                    onChange={(event) => {
                      const contentPath = event.target.value;
                      commit((current) => ({
                        ...current,
                        fetch: current.fetch === undefined
                          ? undefined
                          : { ...current.fetch, response: { ...current.fetch.response, content_path: contentPath || undefined } },
                      }));
                    }}
                  />
                </SettingField>
                <SettingField layout="stack" label={t('st.nbSearch.customHttp.titlePath')} htmlFor={`${instanceId}-ch-fetch-title-path`}>
                  <input
                    id={`${instanceId}-ch-fetch-title-path`}
                    className={INPUT_CLASS}
                    value={selectorText(options.fetch.response?.title_path)}
                    placeholder="title"
                    disabled={disabled}
                    data-nb-search-custom-http-fetch-title-path
                    onChange={(event) => {
                      const titlePath = event.target.value;
                      commit((current) => ({
                        ...current,
                        fetch: current.fetch === undefined
                          ? undefined
                          : { ...current.fetch, response: { ...current.fetch.response, title_path: titlePath || undefined } },
                      }));
                    }}
                  />
                </SettingField>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
