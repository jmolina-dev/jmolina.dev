.PHONY: dev css build clean

css:
	hugo --quiet --destination /tmp/jmolina-stats
	npx --yes tailwindcss@3 -i assets/css/main.css -o assets/css/style.min.css --minify
	rm -rf /tmp/jmolina-stats

dev: css
	hugo server -D --disableFastRender

build: css
	rm -rf public
	hugo --gc --minify

clean:
	rm -rf public resources hugo_stats.json
