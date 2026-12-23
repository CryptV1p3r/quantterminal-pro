//! Things scripts hold by reference: arrays, maps, objects and drawings.

use std::collections::{BTreeMap, HashMap, VecDeque};
use std::rc::Rc;

use super::drawings::Kind;
use super::program::Limits;
use super::value::Value;

/// Objects alive at once.
const MAX_OBJECTS: usize = 1_000_000;
/// Fills between lines alive at once.
const MAX_FILLS: usize = 500;
/// Elements of arrays and maps alive at once.
const MAX_HELD: usize = 10_000_000;

/// A key of a map.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Key {
    Bits(u64),
    Truth(bool),
    Color(u32),
    Text(Rc<str>),
    Ref(u32),
    None,
}

impl Key {
    fn of(value: &Value) -> Self {
        match value {
            Value::Num(x) => Self::Bits(if *x == 0.0 { 0 } else { x.to_bits() }),
            Value::Bool(b) => Self::Truth(*b),
            Value::Color(rgba) => Self::Color(*rgba),
            Value::Str(text) => Self::Text(text.clone()),
            Value::Ref(id) => Self::Ref(*id),
            Value::Na | Value::Tuple(_) => Self::None,
        }
    }
}

/// `map<K, V>`, in the order keys were added.
#[derive(Debug, Clone, Default)]
pub struct Dictionary {
    keys: Vec<Value>,
    values: Vec<Value>,
    places: HashMap<Key, usize>,
}

impl Dictionary {
    /// The keys.
    pub fn keys(&self) -> &[Value] {
        &self.keys
    }

    /// The values, in the order of the keys.
    pub fn values(&self) -> &[Value] {
        &self.values
    }

    /// The value of a key.
    pub fn get(&self, key: &Value) -> Option<&Value> {
        self.places.get(&Key::of(key)).map(|i| &self.values[*i])
    }

    /// Sets the value of a key and gives the one it had.
    pub fn put(&mut self, key: Value, value: Value) -> Option<Value> {
        let place = Key::of(&key);
        if let Some(i) = self.places.get(&place) {
            return Some(std::mem::replace(&mut self.values[*i], value));
        }
        self.places.insert(place, self.keys.len());
        self.keys.push(key);
        self.values.push(value);
        None
    }

    /// Removes a key and gives its value.
    pub fn remove(&mut self, key: &Value) -> Option<Value> {
        let i = self.places.remove(&Key::of(key))?;
        self.keys.remove(i);
        for place in self.places.values_mut().filter(|place| **place > i) {
            *place -= 1;
        }
        Some(self.values.remove(i))
    }

    /// Removes every key.
    pub fn clear(&mut self) {
        *self = Self::default();
    }
}

/// `table`: what `table.new` was given, and its cells by row and column.
#[derive(Debug, Clone)]
pub struct Grid {
    /// Position, columns, rows, colours and widths, in the order of `table.new`.
    pub fields: Vec<Value>,
    /// Cells by row and column, each in the order of `table.cell` from `text` on.
    pub cells: BTreeMap<(usize, usize), Vec<Value>>,
    /// Merged cells: first column, first row, last column, last row.
    pub merged: Vec<[usize; 4]>,
}

/// Something held by reference.
#[derive(Debug, Clone)]
pub enum Object {
    /// `array<T>`
    Array(Vec<Value>),
    /// `array.slice`: the elements `from..to` of another array, not a copy of them.
    Slice {
        /// The array.
        of: Value,
        /// Its first element.
        from: usize,
        /// One past its last.
        to: usize,
    },
    /// `map<K, V>`
    Map(Dictionary),
    /// An object of a type of the script, or a `chart.point`.
    Record(Vec<Value>),
    /// A drawing with its fields in the order of its `new` function.
    Drawing(Kind, Vec<Value>),
    /// `table`
    Grid(Box<Grid>),
    /// A drawing that was removed, which things may still refer to.
    Deleted,
}

/// All objects of a running script.
#[derive(Debug)]
pub struct Heap {
    objects: Vec<Option<Object>>,
    free: Vec<u32>,
    /// Drawings on the chart, oldest first.
    shown: BTreeMap<Kind, VecDeque<u32>>,
    limits: Limits,
    /// Objects made since the last collection.
    made: usize,
    /// How many to make before the next one.
    patience: usize,
    /// Elements of arrays and maps, counting what was dropped since the last collection.
    held: usize,
}

impl Heap {
    /// An empty store that keeps this many drawings.
    pub fn new(limits: Limits) -> Self {
        Self {
            objects: Vec::new(),
            free: Vec::new(),
            shown: BTreeMap::new(),
            limits,
            made: 0,
            patience: 20_000,
            held: 0,
        }
    }

    /// Counts elements about to be stored.
    pub fn hold(&mut self, elements: usize) -> Result<(), String> {
        self.held += elements;
        if self.held > MAX_HELD {
            return Err(
                "The arrays and maps of the script hold more than 10,000,000 elements together"
                    .into(),
            );
        }
        Ok(())
    }

    /// Stores an object.
    pub fn add(&mut self, object: Object) -> Result<Value, String> {
        self.made += 1;
        match &object {
            Object::Array(items) => self.hold(items.len())?,
            Object::Map(map) => self.hold(map.keys.len())?,
            _ => {}
        }
        if let Some(id) = self.free.pop() {
            self.objects[id as usize] = Some(object);
            return Ok(Value::Ref(id));
        }
        if self.objects.len() >= MAX_OBJECTS {
            return Err(
                "The script holds more than 1,000,000 arrays, objects and drawings at once".into(),
            );
        }
        self.objects.push(Some(object));
        Ok(Value::Ref(
            u32::try_from(self.objects.len() - 1).unwrap_or(u32::MAX),
        ))
    }

    /// Stores a drawing and removes the oldest of its kind when there are too many.
    pub fn draw(&mut self, kind: Kind, object: Object) -> Result<Value, String> {
        let value = self.add(object)?;
        let Value::Ref(id) = value else {
            return Ok(value);
        };
        let most = match kind {
            Kind::Line => self.limits.lines,
            Kind::Label => self.limits.labels,
            Kind::Box => self.limits.boxes,
            Kind::Polyline => self.limits.polylines,
            Kind::Linefill | Kind::Table => MAX_FILLS,
        };
        let shown = self.shown.entry(kind).or_default();
        shown.push_back(id);
        if shown.len() > most
            && let Some(oldest) = shown.pop_front()
        {
            self.objects[oldest as usize] = Some(Object::Deleted);
        }
        Ok(value)
    }

    /// Removes a drawing from the chart.
    pub fn delete(&mut self, id: u32) {
        let object = self.objects.get_mut(id as usize).and_then(Option::as_mut);
        let Some(object) = object else { return };
        let kind = match object {
            Object::Drawing(kind, _) => *kind,
            Object::Grid(_) => Kind::Table,
            _ => return,
        };
        *object = Object::Deleted;
        if let Some(shown) = self.shown.get_mut(&kind) {
            shown.retain(|other| *other != id);
        }
    }

    /// The drawings of a kind on the chart, oldest first.
    pub fn shown(&self, kind: Kind) -> impl Iterator<Item = u32> + '_ {
        self.shown.get(&kind).into_iter().flatten().copied()
    }

    /// What `value` refers to.
    pub fn get(&self, value: &Value) -> Option<&Object> {
        match value {
            Value::Ref(id) => self.objects.get(*id as usize)?.as_ref(),
            _ => None,
        }
    }

    /// What `value` refers to, to change it.
    pub fn get_mut(&mut self, value: &Value) -> Option<&mut Object> {
        match value {
            Value::Ref(id) => self.objects.get_mut(*id as usize)?.as_mut(),
            _ => None,
        }
    }

    /// Whether enough was made to make a collection worth it.
    pub fn is_due(&self) -> bool {
        self.made >= self.patience || self.held > MAX_HELD / 2
    }

    /// Frees everything that `roots` and the drawings on the chart do not lead to.
    pub fn collect<'a>(&mut self, roots: impl Iterator<Item = &'a Value>) {
        fn visit(value: &Value, marked: &mut [bool], open: &mut Vec<u32>) {
            match value {
                Value::Ref(id) if !marked[*id as usize] => {
                    marked[*id as usize] = true;
                    open.push(*id);
                }
                Value::Tuple(items) => items.iter().for_each(|item| visit(item, marked, open)),
                _ => {}
            }
        }
        let (mut marked, mut open) = (vec![false; self.objects.len()], Vec::new());
        roots.for_each(|value| visit(value, &mut marked, &mut open));
        for id in self.shown.values().flatten() {
            visit(&Value::Ref(*id), &mut marked, &mut open);
        }
        self.held = 0;
        while let Some(id) = open.pop() {
            let mut each = |values: &[Value]| {
                values
                    .iter()
                    .for_each(|value| visit(value, &mut marked, &mut open))
            };
            match &self.objects[id as usize] {
                Some(Object::Array(items)) => {
                    self.held += items.len();
                    each(items);
                }
                Some(Object::Record(items) | Object::Drawing(_, items)) => each(items),
                Some(Object::Slice { of, .. }) => each(std::slice::from_ref(of)),
                Some(Object::Map(map)) => {
                    self.held += map.keys.len();
                    each(&map.keys);
                    each(&map.values);
                }
                Some(Object::Grid(_) | Object::Deleted) | None => {}
            }
        }
        for (id, marked) in marked.iter().enumerate() {
            if !marked && self.objects[id].is_some() {
                self.objects[id] = None;
                self.free.push(u32::try_from(id).unwrap_or(u32::MAX));
            }
        }
        self.made = 0;
        self.patience = (self.objects.len() - self.free.len()).max(20_000);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_what_nothing_leads_to() {
        let mut heap = Heap::new(Limits::default());
        let inner = heap.add(Object::Array(vec![Value::Num(1.0)])).unwrap();
        let outer = heap.add(Object::Record(vec![inner.clone()])).unwrap();
        let lost = heap.add(Object::Array(Vec::new())).unwrap();
        let line = heap
            .draw(Kind::Line, Object::Drawing(Kind::Line, Vec::new()))
            .unwrap();
        heap.collect([&outer].into_iter());
        assert!(heap.get(&inner).is_some() && heap.get(&line).is_some());
        assert!(heap.get(&lost).is_none());
        assert_eq!(
            heap.add(Object::Deleted).unwrap(),
            lost,
            "its place is used again"
        );
    }

    #[test]
    fn the_oldest_drawing_makes_room() {
        let mut heap = Heap::new(Limits {
            lines: 2,
            ..Limits::default()
        });
        let mut line = || {
            heap.draw(Kind::Line, Object::Drawing(Kind::Line, Vec::new()))
                .unwrap()
        };
        let (first, second, third) = (line(), line(), line());
        assert!(matches!(heap.get(&first), Some(Object::Deleted)));
        assert_eq!(
            heap.shown(Kind::Line).map(Value::Ref).collect::<Vec<_>>(),
            [second, third]
        );
    }

    #[test]
    fn maps_keep_their_order() {
        let mut map = Dictionary::default();
        for key in ["a", "b", "c"] {
            map.put(Value::text(key), Value::Num(1.0));
        }
        assert_eq!(map.remove(&Value::text("a")), Some(Value::Num(1.0)));
        assert_eq!(
            map.put(Value::text("c"), Value::Num(2.0)),
            Some(Value::Num(1.0))
        );
        assert_eq!(map.keys(), [Value::text("b"), Value::text("c")]);
        assert_eq!(map.get(&Value::text("c")), Some(&Value::Num(2.0)));
    }
}
