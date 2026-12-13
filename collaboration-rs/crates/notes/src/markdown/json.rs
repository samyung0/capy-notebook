//! Values as the JS import hands them on: JSON a fence holds read as
//! `JSON.parse` reads it and numbers as `JSON.stringify` writes them, then
//! read back by serde_json (`1.0` is `1`, a large integer its shortest
//! digits), objects in JS property order (array-index keys first, ascending).

use serde_json::{Map, Number, Value};

/// `JSON.parse(text)`; the message is serde_json's.
pub(super) fn parse(text: &str) -> Result<Value, String> {
    let value: Value = serde_json::from_str(text).map_err(|error| error.to_string())?;
    // serde_json nests at most 128 levels, so this recursion is bounded.
    Ok(js_value(value))
}

fn js_value(value: Value) -> Value {
    match value {
        Value::Number(number) => number.as_f64().map_or(Value::Number(number), self::number),
        Value::Array(items) => Value::Array(items.into_iter().map(js_value).collect()),
        Value::Object(map) => Value::Object(js_order(
            map.into_iter()
                .map(|(key, value)| (key, js_value(value)))
                .collect(),
        )),
        other => other,
    }
}

/// A JS number as `JSON.stringify` writes it and serde_json reads it back:
/// NaN and the infinities are null.
pub(super) fn number(value: f64) -> Value {
    if !value.is_finite() {
        return Value::Null;
    }
    serde_json::from_str::<Number>(&crate::json::js_number(value))
        .map(Value::Number)
        .unwrap_or(Value::Null)
}

/// A canonical array index (`"0"`, `"12"`, below 2³² − 1), which a JS object
/// orders before its other keys.
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    key.parse::<u32>().ok().filter(|index| *index != u32::MAX)
}

/// `map`'s keys in JS property order.
pub(super) fn js_order(map: Map<String, Value>) -> Map<String, Value> {
    if !map.keys().any(|key| array_index(key).is_some()) {
        return map;
    }
    let (mut indices, names): (Vec<_>, Vec<_>) = map
        .into_iter()
        .partition(|(key, _)| array_index(key).is_some());
    indices.sort_by_key(|(key, _)| array_index(key));
    indices.into_iter().chain(names).collect()
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn values_read_as_js_reads_them() {
        let value = parse(r#"{"b": 1.0, "2": 12345678901234567890, "1": -0.0, "a": [1.5]}"#);
        assert_eq!(
            serde_json::to_string(&value.unwrap()).unwrap(),
            r#"{"1":0,"2":12345678901234567000,"b":1,"a":[1.5]}"#
        );
    }
}
