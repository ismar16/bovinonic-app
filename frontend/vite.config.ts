import adapter from '@sveltejs/adapter-vercel';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { SvelteKitPWA } from '@vite-pwa/sveltekit';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			// The same cached HTML serves deep links such as /animals/:id offline.
			paths: { relative: false },
			adapter: adapter()
		}),
		SvelteKitPWA({
			registerType: 'autoUpdate',
			manifest: {
				name: 'Gestión Ganadera',
				short_name: 'Ganadería',
				description: 'Sistema de gestión ganadera doble propósito',
				theme_color: '#166534',
				background_color: '#ffffff',
				display: 'standalone',
				scope: '/',
				start_url: '/',
				icons: [
					{ src: 'pwa-192x192.png', sizes: '192x192', type: 'image/png' },
					{ src: 'pwa-512x512.png', sizes: '512x512', type: 'image/png' }
				]
			},
			workbox: {
				navigateFallback: '/',
				globPatterns: [
					'client/**/*.{js,css,ico,svg,png,webp,woff2,webmanifest}',
					'prerendered/**/*.{html,json}'
				]
			},
			devOptions: {
				enabled: false
			}
		})
	]
});
