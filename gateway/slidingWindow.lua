-- slidingWindow.lua
--
-- Sliding window LOG algorithm (not the cheaper-but-approximate "sliding
-- window counter" that interpolates between two fixed windows -- this is
-- the exact version, using a Redis sorted set as the log). Atomic for the
-- same reason the token bucket is: one Lua script, no read-then-write race
-- across concurrent requests or gateway instances.
--
-- Behavioral difference from the token bucket that's worth being able to
-- name in an interview: token bucket allows a BURST up to `capacity` even
-- if the client was idle, then throttles to the refill rate -- it's
-- forgiving of idle-then-burst traffic. Sliding window log enforces "at
-- most N requests in the last W seconds" as a hard, uniform cap with no
-- burst allowance at all -- stricter, and more expensive (O(log N) per
-- request for the sorted-set operations, plus it stores a timestamp per
-- request in the window instead of two numbers).
--
-- KEYS[1] = window key, e.g. "ratelimit:sw:{clientId}"
-- ARGV[1] = max_requests  (e.g. 20)
-- ARGV[2] = window_ms     (e.g. 1000 for "20 requests per second")
-- ARGV[3] = now_ms
--
-- Returns: { allowed (1/0), count_in_window, retry_after_ms }

local key = KEYS[1]
local max_requests = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])

local window_start = now_ms - window_ms

-- drop entries older than the window
redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)

local count = redis.call('ZCARD', key)

local allowed = 0
local retry_after_ms = 0

if count < max_requests then
  -- unique member per request: score and member both = now_ms is not safe
  -- under concurrency (duplicate timestamps would collide as one entry), so
  -- disambiguate with a random suffix
  local member = now_ms .. '-' .. tostring(math.random(1, 1000000000))
  redis.call('ZADD', key, now_ms, member)
  allowed = 1
  count = count + 1
else
  -- retry-after = time until the oldest entry in the window expires
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  if oldest[2] then
    retry_after_ms = math.max(0, (tonumber(oldest[2]) + window_ms) - now_ms)
  else
    retry_after_ms = window_ms
  end
end

redis.call('EXPIRE', key, math.ceil(window_ms / 1000) + 5)

return { allowed, count, retry_after_ms }
