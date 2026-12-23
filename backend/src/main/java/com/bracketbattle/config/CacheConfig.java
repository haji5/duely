package com.bracketbattle.config;

import com.bracketbattle.model.MatchOutcome;
import io.lettuce.core.ClientOptions;
import org.springframework.boot.data.redis.autoconfigure.LettuceClientConfigurationBuilderCustomizer;
import org.springframework.cache.CacheManager;
import org.springframework.cache.annotation.CachingConfigurer;
import org.springframework.cache.annotation.EnableCaching;
import org.springframework.cache.interceptor.CacheErrorHandler;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.data.redis.cache.BatchStrategies;
import org.springframework.data.redis.cache.RedisCacheConfiguration;
import org.springframework.data.redis.cache.RedisCacheManager;
import org.springframework.data.redis.cache.RedisCacheWriter;
import org.springframework.data.redis.connection.RedisConnectionFactory;
import org.springframework.data.redis.serializer.GenericJacksonJsonRedisSerializer;
import org.springframework.data.redis.serializer.RedisSerializationContext;
import org.springframework.data.redis.serializer.StringRedisSerializer;
import tools.jackson.databind.jsontype.BasicPolymorphicTypeValidator;
import tools.jackson.databind.jsontype.PolymorphicTypeValidator;

import java.time.Duration;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Server-side cache in Valkey (Redis-compatible). Entries have absolute TTLs; writes evict the
 * keys they change. If Valkey is unavailable, {@link RedisCacheErrorHandler} turns cache errors
 * into misses and requests are served from Postgres.
 */
@Configuration
@EnableCaching
public class CacheConfig implements CachingConfigurer {

    /** Every cache and its TTL. Unknown cache names fail fast instead of being created on demand. */
    public static final Map<String, Duration> CACHES = Map.ofEntries(
            // First pages of the unfiltered lists, and the home page. Evicted when a bracket is
            // added, hidden or deleted; not per run, so the TTL bounds how stale run counts and
            // the popular order get.
            Map.entry("bracketPages", Duration.ofMinutes(2)),
            Map.entry("home", Duration.ofMinutes(2)),
            Map.entry("sitemap", Duration.ofMinutes(10)),
            Map.entry("bracket", Duration.ofMinutes(30)),         // evicted on every counted run (its run count)
            Map.entry("bracketItems", Duration.ofMinutes(30)),
            Map.entry("bracketRankings", Duration.ofMinutes(10)), // evicted on every counted run
            Map.entry("bracketComments", Duration.ofMinutes(5)),  // evicted on every counted run with a comment
            Map.entry("userResults", Duration.ofMinutes(10)),     // evicted on every run by that user
            Map.entry("youtubeSearch", Duration.ofHours(24)),
            Map.entry("youtubeNoMatch", Duration.ofHours(1)),    // searches none of whose top results can be embedded
            Map.entry("spotifyPlaylist", Duration.ofHours(1)));

    // Bump when the cached JSON shape changes, so old entries are ignored instead of failing to parse.
    private static final String KEY_PREFIX = "duely:v8:";

    private final RedisCacheErrorHandler redisCacheErrorHandler;

    public CacheConfig(RedisCacheErrorHandler redisCacheErrorHandler) {
        this.redisCacheErrorHandler = redisCacheErrorHandler;
    }

    @Override
    public CacheErrorHandler errorHandler() {
        return redisCacheErrorHandler;
    }

    @Bean
    public CacheManager cacheManager(RedisConnectionFactory redisConnectionFactory) {
        GenericJacksonJsonRedisSerializer serializer = GenericJacksonJsonRedisSerializer.builder()
                .enableDefaultTyping(cacheTypeValidator())
                .build();
        RedisCacheConfiguration defaults = RedisCacheConfiguration.defaultCacheConfig()
                .prefixCacheNameWith(KEY_PREFIX)
                .serializeKeysWith(RedisSerializationContext.SerializationPair.fromSerializer(new StringRedisSerializer()))
                .serializeValuesWith(RedisSerializationContext.SerializationPair.fromSerializer(serializer))
                .disableCachingNullValues();

        Map<String, RedisCacheConfiguration> configurations = new HashMap<>();
        CACHES.forEach((name, ttl) -> configurations.put(name, defaults.entryTtl(ttl)));

        // SCAN instead of KEYS when a whole cache is cleared, so Valkey is never blocked. Writes
        // are immediate: with Lettuce the default is fire-and-forget, so a read's put could land
        // after the eviction that follows it and keep a stale value (a hidden bracket still
        // public, an old leaderboard) for the whole TTL.
        RedisCacheWriter writer = RedisCacheWriter.create(redisConnectionFactory, config -> config
                .batchStrategy(BatchStrategies.scan(1000))
                .immediateWrites());
        return RedisCacheManager.builder(writer)
                .cacheDefaults(defaults)
                .withInitialCacheConfigurations(configurations)
                .disableCreateOnMissingCache()
                .build();
    }

    /**
     * Fail fast while Valkey is down: commands are rejected immediately instead of queueing until
     * the command timeout, so a cache outage adds no latency to requests.
     */
    @Bean
    public LettuceClientConfigurationBuilderCustomizer rejectCommandsWhileDisconnected() {
        return builder -> builder.clientOptions(ClientOptions.builder()
                .disconnectedBehavior(ClientOptions.DisconnectedBehavior.REJECT_COMMANDS)
                .build());
    }

    /**
     * The types cached JSON may name. The serializer has its own Jackson mapper (not a bean, so
     * Boot's HTTP mapper is untouched) that writes type information so values round-trip.
     * SECURITY: only our DTO package, {@link MatchOutcome}, and an explicit list of JDK
     * value/collection types are allowed. Allowing every subtype of Object (or broad packages like
     * java.util or entities/services) would let anyone who can write to Valkey trigger
     * arbitrary-class deserialization gadgets.
     */
    private static PolymorphicTypeValidator cacheTypeValidator() {
        return BasicPolymorphicTypeValidator.builder()
                .allowIfSubType("com.bracketbattle.dto.")
                .allowIfSubType(MatchOutcome.class)
                .allowIfSubType(JDK_CACHE_TYPES)
                .build();
    }

    private static final Pattern JDK_CACHE_TYPES = Pattern.compile(
            "java\\.util\\.(ArrayList|LinkedList|HashMap|LinkedHashMap|TreeMap|HashSet|LinkedHashSet|TreeSet)"
                    + "|java\\.time\\.(Instant|LocalDate|LocalDateTime|OffsetDateTime|ZonedDateTime|Duration)"
                    + "|java\\.lang\\.(String|Boolean|Byte|Short|Integer|Long|Float|Double|Character)");
}
