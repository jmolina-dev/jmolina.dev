.PHONY: dev css build clean

css:
	hugo --quiet --destination /tmp/jmolina-stats
	npx --yes tailwindcss@3 -i assets/css/main.css -o static/css/style.css --minify
	rm -rf /tmp/jmolina-stats

dev: css
	hugo server -D --disableFastRender

build:
	rm -rf public
	hugo --gc --minify
	npx --yes tailwindcss@3 -i assets/css/main.css -o public/css/style.css --minify

clean:
	rm -rf public resources hugo_stats.json
