package com.bracketbattle.controller;

import com.bracketbattle.repository.BracketListRepository;
import com.bracketbattle.seo.PageHeads;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.cache.Cache;
import org.springframework.cache.CacheManager;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.util.HtmlUtils;

import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.List;
import java.util.function.Supplier;

/**
 * /sitemap.xml (proxied as-is by nginx): home, browse, about, every public bracket, and the
 * results page of each bracket with a counted run, all read from the counters on the bracket
 * rows. A sitemap file may hold at most 50,000 URLs, and each bracket gives up to two, so past
 * that /sitemap.xml becomes a sitemap index of /sitemap-1.xml, /sitemap-2.xml, ... with
 * {@link #bracketsPerFile} brackets each, in id order (a file's brackets only change when one
 * goes). URLs use app.public-base-url, never the Host header. Not cached in Valkey: crawlers ask
 * rarely, and nginx lets them cache it for an hour.
 *
 * <p>/robots.txt lives here too, so its {@code Sitemap:} line names the same origin.
 */
@RestController
public class SitemapController {

    private static final Logger log = LoggerFactory.getLogger(SitemapController.class);
    private static final MediaType XML = new MediaType(MediaType.APPLICATION_XML, StandardCharsets.UTF_8);
    private static final MediaType TEXT = new MediaType(MediaType.TEXT_PLAIN, StandardCharsets.UTF_8);
    /** Pages that are no use in search results; keep in step with the routes in App.tsx. */
    private static final String ROBOTS = """
            User-agent: *
            Disallow: /create
            Disallow: /admin
            Disallow: /api/

            Sitemap: %s/sitemap.xml
            """;
    private static final String[] STATIC_PAGES = {"/", "/browse", "/about"};

    private final BracketListRepository brackets;
    private final PageHeads pageHeads;
    private final CacheManager cacheManager;
    private final int bracketsPerFile;

    public SitemapController(BracketListRepository brackets, PageHeads pageHeads, CacheManager cacheManager,
                             @Value("${app.sitemap.max-urls-per-file:50000}") int maxUrlsPerFile) {
        this.brackets = brackets;
        this.pageHeads = pageHeads;
        this.cacheManager = cacheManager;
        // The static pages go in the first file, alongside its brackets.
        this.bracketsPerFile = (maxUrlsPerFile - STATIC_PAGES.length) / 2;
    }

    @GetMapping("/robots.txt")
    public ResponseEntity<String> robots() {
        return ResponseEntity.ok().contentType(TEXT).body(ROBOTS.formatted(pageHeads.origin()));
    }

    @GetMapping("/sitemap.xml")
    public ResponseEntity<String> sitemap() {
        return xml(cached("index", () -> {
            int files = fileCount();
            if (files <= 1) {
                return urlset(1);
            }
            StringBuilder xml = new StringBuilder("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                    + "<sitemapindex xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n");
            for (int n = 1; n <= files; n++) {
                xml.append("  <sitemap><loc>").append(HtmlUtils.htmlEscape(pageHeads.origin() + "/sitemap-" + n + ".xml"))
                        .append("</loc></sitemap>\n");
            }
            xml.append("</sitemapindex>\n");
            return xml.toString();
        }));
    }

    /** One part of the index. Part 1 always exists; it is the whole sitemap while there is no index. */
    @GetMapping("/sitemap-{part}.xml")
    public ResponseEntity<String> sitemapPart(@PathVariable String part) {
        int n;
        try {
            n = Integer.parseInt(part);
        } catch (NumberFormatException e) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).build();
        }
        if (n < 1 || n > Math.max(1, fileCount())) {
            return ResponseEntity.status(HttpStatus.NOT_FOUND).build();
        }
        return xml(cached("part:" + n, () -> urlset(n)));
    }

    /** Serves the rendered XML from the sitemap cache, falling back to Postgres if Valkey is down. */
    private String cached(String key, Supplier<String> render) {
        Cache cache = cacheManager.getCache("sitemap");
        if (cache != null) {
            try {
                String hit = cache.get(key, String.class);
                if (hit != null) return hit;
            } catch (RuntimeException e) {
                log.warn("Could not read sitemap cache {}: {}", key, e.getMessage());
            }
        }
        String rendered = render.get();
        if (cache != null) {
            try {
                cache.put(key, rendered);
            } catch (RuntimeException e) {
                log.warn("Could not write sitemap cache {}: {}", key, e.getMessage());
            }
        }
        return rendered;
    }

    private int fileCount() {
        return (int) Math.ceilDiv(brackets.countListed(), (long) bracketsPerFile);
    }

    private String urlset(int part) {
        StringBuilder xml = new StringBuilder("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n"
                + "<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n");
        if (part == 1) {
            Instant newestBracket = brackets.newestListed();
            url(xml, "/", newestBracket);
            url(xml, "/browse", newestBracket);
            url(xml, "/about", null);
        }
        List<BracketListRepository.SitemapEntry> entries = brackets.sitemapEntries((long) (part - 1) * bracketsPerFile, bracketsPerFile);
        entries.forEach(b -> url(xml, "/bracket/" + b.id(), b.createdAt()));
        entries.stream().filter(b -> b.lastRunAt() != null)
                .forEach(b -> url(xml, "/results/" + b.id(), b.lastRunAt()));
        xml.append("</urlset>\n");
        return xml.toString();
    }

    private void url(StringBuilder xml, String path, Instant lastmod) {
        xml.append("  <url><loc>").append(HtmlUtils.htmlEscape(pageHeads.origin() + path)).append("</loc>");
        if (lastmod != null) {
            xml.append("<lastmod>").append(lastmod.truncatedTo(ChronoUnit.SECONDS)).append("</lastmod>");
        }
        xml.append("</url>\n");
    }

    private static ResponseEntity<String> xml(String body) {
        return ResponseEntity.ok().contentType(XML).body(body);
    }
}
