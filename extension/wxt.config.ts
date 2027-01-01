import { defineConfig } from 'wxt';
import tailwindcss from '@tailwindcss/vite';
import { EXTENSION_PUBLIC_KEY, FIREFOX_EXTENSION_ID } from '../shared/constants.ts';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  vite: () => ({ plugins: [tailwindcss()] }),
  manifest: ({ browser }) =>
    browser === 'firefox'
      ? {
          name: 'DoAnything',
          permissions: ['nativeMessaging', 'tabs', 'storage', 'unlimitedStorage', 'notifications', 'downloads', 'alarms', 'scripting', 'sessions'],
          optional_permissions: ['userScripts'], // Gecko: optional-only, asked from the setup page
          host_permissions: ['<all_urls>'],
          browser_specific_settings: { gecko: { id: FIREFOX_EXTENSION_ID, strict_min_version: '153.0', data_collection_permissions: { required: ['none'] } } },
        }
      : {
          name: 'DoAnything',
          key: EXTENSION_PUBLIC_KEY,
          permissions: ['userScripts', 'nativeMessaging', 'tabs', 'storage', 'unlimitedStorage', 'debugger', 'notifications', 'downloads', 'alarms', 'scripting', 'offscreen', 'favicon', 'identity', 'identity.email'], // identity: the account names the profile in `da`
          host_permissions: ['<all_urls>'],
        },
});
