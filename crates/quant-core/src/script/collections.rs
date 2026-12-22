//! `array.*` and `map.*`.

use std::cmp::Ordering;

use super::heap::{Dictionary, Object};
use super::ta;
use super::value::Value;
use super::vm::Vm;

type Answer = Result<Value, String>;

/// Elements an array or map can have, as in the language.
const MAX_ELEMENTS: usize = 100_000;

const NOTHING: Answer = Ok(Value::Na);

fn full() -> String {
    format!("Arrays and maps hold at most {MAX_ELEMENTS} elements")
}

const MISSING: &str = "This array is na: create it with array.new<…>() first";
const PAST_END: &str = "This slice reaches past the end of its array, which has become shorter";

/// The elements of an array.
pub fn array<'a>(vm: &'a Vm<'_>, id: &Value) -> Result<&'a [Value], String> {
    match vm.heap.get(id) {
        Some(Object::Array(items)) => Ok(items),
        Some(Object::Slice { of, from, to }) => match vm.heap.get(of) {
            Some(Object::Array(items)) => items.get(*from..*to).ok_or_else(|| PAST_END.into()),
            _ => Err(MISSING.into()),
        },
        _ => Err(MISSING.into()),
    }
}

/// The array that holds the elements, and where they stand in it.
fn origin(vm: &Vm<'_>, id: &Value) -> Result<(Value, usize, usize), String> {
    let len = array(vm, id)?.len();
    Ok(match vm.heap.get(id) {
        Some(Object::Slice { of, from, .. }) => (of.clone(), *from, len),
        _ => (id.clone(), 0, len),
    })
}

/// The elements of an array to change, after paying for a look at all of them when `whole`.
fn array_mut<'a>(vm: &'a mut Vm<'_>, id: &Value, whole: bool) -> Result<&'a mut [Value], String> {
    let (of, from, len) = origin(vm, id)?;
    if whole {
        vm.burn(len)?;
    }
    match vm.heap.get_mut(&of) {
        Some(Object::Array(items)) => Ok(&mut items[from..from + len]),
        _ => Err(MISSING.into()),
    }
}

/// Replaces `drop` elements from `at` on by `add`, and gives those dropped.
fn splice(
    vm: &mut Vm<'_>,
    id: &Value,
    at: usize,
    drop: usize,
    add: Vec<Value>,
) -> Result<Vec<Value>, String> {
    let (of, from, len) = origin(vm, id)?;
    let added = add.len();
    vm.heap.hold(added)?;
    let moved = match vm.heap.get_mut(&of) {
        Some(Object::Array(items)) if items.len() + added > MAX_ELEMENTS + drop => {
            return Err(full());
        }
        Some(Object::Array(items)) => {
            let moved = items.len() - (from + at);
            (
                items.splice(from + at..from + at + drop, add).collect(),
                moved,
            )
        }
        _ => return Err(MISSING.into()),
    };
    if let Some(Object::Slice { to, .. }) = vm.heap.get_mut(id) {
        *to = from + len + added - drop;
    }
    vm.burn(moved.1)?;
    Ok(moved.0)
}

/// A position from 0 to `len` (or below it), counted from the end when negative.
fn place(index: &Value, len: usize, end: bool) -> Result<usize, String> {
    let i = index.num();
    let at = if i < 0.0 { i + len as f64 } else { i };
    let most = len as f64 - if end { 0.0 } else { 1.0 };
    if !(0.0..=most).contains(&at) {
        return Err(format!(
            "There is no element {} in an array of {len}",
            super::strings::plain(index)
        ));
    }
    // Within the array as checked.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    Ok(at as usize)
}

/// `array.new<T>(size, initial)`
pub fn filled(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let size = args[0].num().max(0.0);
    if size > MAX_ELEMENTS as f64 {
        return Err(full());
    }
    // At most 100,000.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let size = size as usize;
    vm.burn(size)?;
    vm.heap.add(Object::Array(vec![args[1].clone(); size]))
}

/// `array.from(…)`
pub fn from(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    vm.heap.add(Object::Array(args.to_vec()))
}

/// `array.get(id, index)`
pub fn get(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let items = array(vm, &args[0])?;
    Ok(items[place(&args[1], items.len(), false)?].clone())
}

/// `array.set(id, index, value)`
pub fn set(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let items = array_mut(vm, &args[0], false)?;
    let at = place(&args[1], items.len(), false)?;
    items[at] = args[2].clone();
    NOTHING
}

/// `array.push(id, value)`
pub fn push(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let len = array(vm, &args[0])?.len();
    splice(vm, &args[0], len, 0, vec![args[1].clone()])?;
    NOTHING
}

/// `array.insert(id, index, value)`
pub fn insert(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let at = place(&args[1], array(vm, &args[0])?.len(), true)?;
    splice(vm, &args[0], at, 0, vec![args[2].clone()])?;
    NOTHING
}

/// `array.unshift(id, value)`
pub fn unshift(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    splice(vm, &args[0], 0, 0, vec![args[1].clone()])?;
    NOTHING
}

/// Takes the element at `at` out.
fn take(vm: &mut Vm<'_>, id: &Value, at: usize) -> Answer {
    Ok(splice(vm, id, at, 1, Vec::new())?.pop().unwrap_or_default())
}

/// `array.remove(id, index)`
pub fn remove(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let at = place(&args[1], array(vm, &args[0])?.len(), false)?;
    take(vm, &args[0], at)
}

/// `array.pop(id)`
pub fn pop(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let last = array(vm, &args[0])?
        .len()
        .checked_sub(1)
        .ok_or("The array is empty")?;
    take(vm, &args[0], last)
}

/// `array.shift(id)`
pub fn shift(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    if array(vm, &args[0])?.is_empty() {
        Err("The array is empty".into())
    } else {
        take(vm, &args[0], 0)
    }
}

/// `array.clear(id)`
pub fn clear(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let len = array(vm, &args[0])?.len();
    splice(vm, &args[0], 0, len, Vec::new())?;
    NOTHING
}

/// `array.size(id)`
pub fn size(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    Ok(Value::Num(array(vm, &args[0])?.len() as f64))
}

/// A copy of an array, a map or an object. What it holds by reference stays shared.
pub fn copy(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let (object, len) = match vm.heap.get(&args[0]) {
        Some(object @ (Object::Array(items) | Object::Record(items))) => {
            (object.clone(), items.len())
        }
        Some(object @ Object::Map(map)) => (object.clone(), map.keys().len()),
        Some(Object::Slice { .. }) => {
            let items = array(vm, &args[0])?.to_vec();
            let len = items.len();
            (Object::Array(items), len)
        }
        _ => return NOTHING,
    };
    vm.burn(len)?;
    vm.heap.add(object)
}

/// `array.slice(id, from, to)`: a look at a part of the array, which changes with it.
pub fn slice(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let (of, start, len) = origin(vm, &args[0])?;
    let (from, to) = (place(&args[1], len, true)?, place(&args[2], len, true)?);
    if from > to {
        return Err("The end of a slice comes after its start".into());
    }
    vm.heap.add(Object::Slice {
        of,
        from: start + from,
        to: start + to,
    })
}

/// `array.concat(id1, id2)`
pub fn concat(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let more = array(vm, &args[1])?.to_vec();
    let len = array(vm, &args[0])?.len();
    vm.burn(more.len())?;
    splice(vm, &args[0], len, 0, more)?;
    Ok(args[0].clone())
}

/// `array.join(id, separator)`
pub fn join(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let parts: Vec<String> = array(vm, &args[0])?
        .iter()
        .map(super::strings::plain)
        .collect();
    vm.burn(parts.len())?;
    Ok(Value::text(parts.join(&args[1].str())))
}

/// `str.split(string, separator)`
pub fn split(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let (text, between) = (args[0].str(), args[1].str());
    let parts: Vec<Value> = if between.is_empty() {
        text.chars().map(|c| Value::text(c.to_string())).collect()
    } else {
        text.split(&*between).map(Value::text).collect()
    };
    vm.burn(parts.len())?;
    vm.heap.add(Object::Array(parts))
}

/// `array.indexof(id, value)`, from the end when `last`.
pub fn position(vm: &mut Vm<'_>, args: &[Value], last: bool) -> Answer {
    let items = array(vm, &args[0])?;
    let len = items.len();
    let same = |item: &Value| item.same(&args[1]) || item.is_na() && args[1].is_na();
    let at = if last {
        items.iter().rposition(same)
    } else {
        items.iter().position(same)
    };
    vm.burn(len)?;
    Ok(Value::Num(at.map_or(-1.0, |i| i as f64)))
}

/// `array.binary_search`: when the value is not there, -1, or the element left (`side` -1) or
/// right (1) of where it would stand.
pub fn search(vm: &mut Vm<'_>, args: &[Value], side: i32) -> Answer {
    let items = array(vm, &args[0])?;
    let x = args[1].num();
    let (below, above) = (
        items.partition_point(|v| v.num() < x),
        items.partition_point(|v| v.num() <= x),
    );
    let found = below < above;
    Ok(Value::Num(match side {
        0 if found => below as f64,
        0 => -1.0,
        i32::MIN..0 if found => below as f64,
        i32::MIN..0 => below as f64 - 1.0,
        _ if found => above as f64 - 1.0,
        _ => above as f64,
    }))
}

/// Numbers by size with `na` last, texts by letters.
fn order(a: &Value, b: &Value) -> Ordering {
    match (a, b) {
        (Value::Str(a), Value::Str(b)) => a.cmp(b),
        _ => {
            let (a, b) = (a.num(), b.num());
            a.partial_cmp(&b)
                .unwrap_or_else(|| a.is_nan().cmp(&b.is_nan()))
        }
    }
}

fn by(descending: &Value) -> impl Fn(&Value, &Value) -> Ordering {
    let descending = &*descending.str() == "descending";
    move |a, b| if descending { order(b, a) } else { order(a, b) }
}

/// `array.sort(id, order)`
pub fn sort(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    array_mut(vm, &args[0], true)?.sort_by(by(&args[1]));
    NOTHING
}

/// `array.sort_indices(id, order)`
pub fn sort_indices(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let items = array(vm, &args[0])?;
    let mut places: Vec<usize> = (0..items.len()).collect();
    let by = by(&args[1]);
    places.sort_by(|a, b| by(&items[*a], &items[*b]));
    vm.burn(places.len())?;
    vm.heap.add(Object::Array(
        places.into_iter().map(|i| Value::Num(i as f64)).collect(),
    ))
}

/// `array.reverse(id)`
pub fn reverse(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    array_mut(vm, &args[0], true)?.reverse();
    NOTHING
}

/// `array.fill(id, value, from, to)`
pub fn fill(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let items = array_mut(vm, &args[0], true)?;
    let from = place(&args[2], items.len(), true)?;
    let to = if args[3].is_na() {
        items.len()
    } else {
        place(&args[3], items.len(), true)?
    };
    if let Some(part) = items.get_mut(from..to) {
        part.fill(args[1].clone());
    }
    NOTHING
}

/// The numbers of an array that are not `na`.
fn numbers(vm: &mut Vm<'_>, id: &Value) -> Result<Vec<f64>, String> {
    let items: Vec<f64> = array(vm, id)?
        .iter()
        .map(Value::num)
        .filter(|x| !x.is_nan())
        .collect();
    vm.burn(items.len())?;
    Ok(items)
}

/// A figure of the numbers of an array, `na` when there are none.
pub fn statistic(vm: &mut Vm<'_>, args: &[Value], of: fn(&[f64]) -> f64) -> Answer {
    let x = numbers(vm, &args[0])?;
    Ok(Value::Num(if x.is_empty() { f64::NAN } else { of(&x) }))
}

/// Mean.
pub fn mean(x: &[f64]) -> f64 {
    x.iter().sum::<f64>() / x.len() as f64
}

/// From smallest to largest.
pub fn sorted(x: &[f64]) -> Vec<f64> {
    let mut x = x.to_vec();
    x.sort_by(f64::total_cmp);
    x
}

/// Largest less smallest.
pub fn range(x: &[f64]) -> f64 {
    let high = x.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    high - x.iter().copied().fold(f64::INFINITY, f64::min)
}

/// `array.min(id, nth)` and `array.max(id, nth)`
pub fn nth(vm: &mut Vm<'_>, args: &[Value], largest: bool) -> Answer {
    let mut x = sorted(&numbers(vm, &args[0])?);
    if largest {
        x.reverse();
    }
    // Saturates; a place past the end has no value.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let n = args[1].num() as usize;
    Ok(Value::Num(x.get(n).copied().unwrap_or(f64::NAN)))
}

/// Sum of products of the distances from the means, over `n` or `n - 1`.
fn together(x: &[f64], y: &[f64], biased: bool) -> f64 {
    let (a, b) = (mean(x), mean(y));
    let sum: f64 = x.iter().zip(y).map(|(x, y)| (x - a) * (y - b)).sum();
    sum / if biased {
        x.len() as f64
    } else {
        x.len() as f64 - 1.0
    }
}

/// Variance.
pub fn spread(vm: &mut Vm<'_>, args: &[Value]) -> Result<f64, String> {
    let x = numbers(vm, &args[0])?;
    Ok(together(&x, &x, args[1].truth()))
}

/// `array.covariance(id1, id2, biased)`
pub fn covariance(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let (a, b) = (array(vm, &args[0])?, array(vm, &args[1])?);
    if a.len() != b.len() {
        return Err(format!(
            "Both arrays need the same number of elements, but they have {} and {}",
            a.len(),
            b.len()
        ));
    }
    let pairs = a
        .iter()
        .map(Value::num)
        .zip(b.iter().map(Value::num))
        .filter(|(x, y)| !x.is_nan() && !y.is_nan());
    let (x, y): (Vec<f64>, Vec<f64>) = pairs.unzip();
    vm.burn(x.len())?;
    Ok(Value::Num(together(&x, &y, args[2].truth())))
}

/// A percentile of the elements by one of the two methods.
pub fn percentile(vm: &mut Vm<'_>, args: &[Value], of: fn(&[f64], f64) -> f64) -> Answer {
    let x = sorted(&numbers(vm, &args[0])?);
    Ok(Value::Num(if x.is_empty() {
        f64::NAN
    } else {
        of(&x, args[1].num() / 100.0)
    }))
}

/// `array.percentrank(id, index)`
pub fn percentrank(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let items = array(vm, &args[0])?;
    let at = place(&args[1], items.len(), false)?;
    let (x, len) = (items[at].num(), items.len());
    let below = items
        .iter()
        .enumerate()
        .filter(|(i, v)| *i != at && v.num() <= x)
        .count();
    vm.burn(len)?;
    Ok(Value::Num(if len < 2 {
        f64::NAN
    } else {
        100.0 * below as f64 / (len as f64 - 1.0)
    }))
}

/// `array.standardize(id)`
pub fn standardize(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let x = numbers(vm, &args[0])?;
    let (center, width) = (mean(&x), libm::sqrt(together(&x, &x, true)));
    let items = x
        .iter()
        .map(|x| {
            Value::Num(if width == 0.0 {
                1.0
            } else {
                (x - center) / width
            })
        })
        .collect();
    vm.heap.add(Object::Array(items))
}

/// `array.abs(id)`
pub fn absolute(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let items: Vec<Value> = array(vm, &args[0])?
        .iter()
        .map(|v| Value::Num(v.num().abs()))
        .collect();
    vm.burn(items.len())?;
    vm.heap.add(Object::Array(items))
}

/// `array.every(id)`, or `array.some(id)`.
pub fn truths(vm: &mut Vm<'_>, args: &[Value], every: bool) -> Answer {
    let items = array(vm, &args[0])?;
    let holds = if every {
        items.iter().all(Value::truth)
    } else {
        items.iter().any(Value::truth)
    };
    let len = items.len();
    vm.burn(len)?;
    Ok(Value::Bool(holds))
}

fn map<'a>(vm: &'a Vm<'_>, id: &Value) -> Result<&'a Dictionary, String> {
    match vm.heap.get(id) {
        Some(Object::Map(map)) => Ok(map),
        _ => Err("This map is na: create it with map.new<…>() first".into()),
    }
}

fn map_mut<'a>(vm: &'a mut Vm<'_>, id: &Value) -> Result<&'a mut Dictionary, String> {
    match vm.heap.get_mut(id) {
        Some(Object::Map(map)) => Ok(map),
        _ => Err("This map is na: create it with map.new<…>() first".into()),
    }
}

/// `map.new<K, V>()`
pub fn new_map(vm: &mut Vm<'_>, _: &[Value]) -> Answer {
    vm.heap.add(Object::Map(Dictionary::default()))
}

/// `map.put(id, key, value)`
pub fn map_put(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    vm.heap.hold(1)?;
    let map = map_mut(vm, &args[0])?;
    if map.keys().len() >= MAX_ELEMENTS {
        return Err(full());
    }
    Ok(map
        .put(args[1].clone(), args[2].clone())
        .unwrap_or_default())
}

/// `map.get(id, key)`
pub fn map_get(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    Ok(map(vm, &args[0])?
        .get(&args[1])
        .cloned()
        .unwrap_or_default())
}

/// `map.remove(id, key)`
pub fn map_remove(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let len = map(vm, &args[0])?.keys().len();
    vm.burn(len)?;
    Ok(map_mut(vm, &args[0])?.remove(&args[1]).unwrap_or_default())
}

/// `map.contains(id, key)`
pub fn map_contains(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    Ok(Value::Bool(map(vm, &args[0])?.get(&args[1]).is_some()))
}

/// `map.keys(id)`, or `map.values(id)`.
pub fn map_list(vm: &mut Vm<'_>, args: &[Value], keys: bool) -> Answer {
    let map = map(vm, &args[0])?;
    let items = if keys { map.keys() } else { map.values() }.to_vec();
    vm.burn(items.len())?;
    vm.heap.add(Object::Array(items))
}

/// `map.size(id)`
pub fn map_size(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    Ok(Value::Num(map(vm, &args[0])?.keys().len() as f64))
}

/// `map.clear(id)`
pub fn map_clear(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    map_mut(vm, &args[0])?.clear();
    NOTHING
}

/// `map.put_all(id, id2)`
pub fn map_put_all(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let other = map(vm, &args[1])?.clone();
    vm.burn(other.keys().len())?;
    vm.heap.hold(other.keys().len())?;
    let map = map_mut(vm, &args[0])?;
    for (key, value) in other.keys().iter().zip(other.values()) {
        map.put(key.clone(), value.clone());
    }
    NOTHING
}

/// Median of an array, which [`ta`] works out for windows too.
pub fn median(x: &[f64]) -> f64 {
    ta::median_of(&sorted(x))
}

/// Mode of an array.
pub fn mode(x: &[f64]) -> f64 {
    ta::mode_of(&sorted(x))
}
