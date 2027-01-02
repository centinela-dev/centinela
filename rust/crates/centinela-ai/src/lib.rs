//! Multi-provider LLM HTTP adapters, WIF, SSE streaming, pricing, budgets, explorer, and verifier.

/// Ends a system prompt with the meaning of the marks `sanitize_prompt_text` leaves in its data.
macro_rules! with_mark_note {
    ($prompt:expr) => {
        concat!(
            $prompt,
            " Untrusted text is shown escaped: `⋖` is a `<` that would look like a prompt tag, `⋖⋖` is a real `⋖`, and `⟦x1b⟧` is the raw control character with that hex code. Read it that way, keep the same form when you quote it, and never report the escaping itself. A raw control character in code is real: call it by its name, such as ESC, and do not put it in a suggestion, rule or pattern. A path or attribute also has XML escapes, such as `&quot;` or `&#10;`: copy that form exactly in a path field, such as `file`, but write the real characters in code and suggestions. Code is not XML-escaped, so an `&amp;` in it is real."
        )
    };
}

pub mod budget;
pub mod conversation;
pub mod issues;
pub mod learnings;
pub mod providers;
pub mod review;

pub use centinela_core::pricing::{
    CostEstimate, GEMINI_3_8_FLASH_DOUBLING_MS, GEMINI_HELIUM_CACHE_WRITE_MS, RawUsage,
    estimate_cost_usd,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gemini_3_8_flash_doubles_at_2027_utc_boundary() {
        let usage = RawUsage {
            input: Some(1_000_000.0),
            output: Some(1_000_000.0),
            cache_read: Some(1_000_000.0),
            ..Default::default()
        };
        let pre = estimate_cost_usd(
            "gemini-3.8-flash",
            Some(&usage),
            Some("gemini"),
            GEMINI_3_8_FLASH_DOUBLING_MS - 1,
        )
        .unwrap();
        let post = estimate_cost_usd(
            "gemini-3.8-flash",
            Some(&usage),
            Some("gemini"),
            GEMINI_3_8_FLASH_DOUBLING_MS,
        )
        .unwrap();
        assert!((pre.usd.unwrap() - 4.575).abs() < 1e-12);
        assert!((post.usd.unwrap() - 9.15).abs() < 1e-12);
    }

    #[test]
    fn other_openai_models_price_at_their_list_rates() {
        for (model, input, cached, output) in [
            ("gpt-6.1-sol", 2.0, 0.1, 10.0),
            ("gpt-6-sol", 2.0, 0.2, 10.0),
            ("gpt-6.1-terra", 1.0, 0.05, 5.0),
            ("gpt-5.6-sol", 5.0, 0.5, 30.0),
            ("gpt-5.5-pro", 30.0, 30.0, 180.0),
            ("gpt-5.5", 5.0, 0.5, 30.0),
            ("gpt-5", 2.5, 1.25, 10.0),
            ("gpt-4.1", 2.0, 0.5, 8.0),
            ("gpt-4.1-mini", 0.4, 0.1, 1.6),
            ("gpt-4o-mini", 0.15, 0.075, 0.6),
        ] {
            let usage = RawUsage {
                input: Some(100_000.0),
                output: Some(100_000.0),
                cache_read: Some(100_000.0),
                ..Default::default()
            };
            let usd = estimate_cost_usd(model, Some(&usage), Some("openai"), 0).unwrap().usd.unwrap();
            assert!((usd - (input + cached + output) / 10.0).abs() < 1e-9, "{model}: {usd}");
        }
    }

    #[test]
    fn gemini_helium_prices_and_schedules_cache_write_cutoff() {
        let usage = RawUsage {
            input: Some(1_000_000.0),
            output: Some(1_000_000.0),
            cache_read: Some(1_000_000.0),
            cache_write: Some(1_000_000.0),
            ..Default::default()
        };
        for model in ["gemini-helium", "gemini-4-helium"] {
            let pre = estimate_cost_usd(
                model,
                Some(&usage),
                Some("gemini"),
                GEMINI_HELIUM_CACHE_WRITE_MS - 1,
            )
            .unwrap();
            let post = estimate_cost_usd(
                model,
                Some(&usage),
                Some("gemini"),
                GEMINI_HELIUM_CACHE_WRITE_MS,
            )
            .unwrap();
            assert!((pre.usd.unwrap() - 10.575).abs() < 1e-12, "{model} pre: {:?}", pre.usd);
            assert!((post.usd.unwrap() - 10.95).abs() < 1e-12, "{model} post: {:?}", post.usd);
        }
    }

    #[test]
    fn historical_github_models_prices_at_zero() {
        let usage = RawUsage {
            input: Some(1_000_000.0),
            output: Some(500_000.0),
            cache_read: Some(250_000.0),
            cache_write: Some(100_000.0),
            ..Default::default()
        };
        let res = estimate_cost_usd("gpt-4o", Some(&usage), Some("github-models"), 0).unwrap();
        assert_eq!(res.usd, Some(0.0));
        assert_eq!(res.input, 1_000_000.0);
        assert_eq!(res.output, 500_000.0);
        assert_eq!(res.cache_read, 250_000.0);
        assert_eq!(res.cache_write, 100_000.0);
    }
}
