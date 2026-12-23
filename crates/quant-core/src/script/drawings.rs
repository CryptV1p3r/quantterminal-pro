//! Lines, labels, boxes, tables and the rest a script puts on the chart.
//!
//! A drawing is a list of fields in the order of its `new` function, so the signature in the
//! library names them here, in the setters and in the output.

use std::collections::BTreeMap;

use serde_json::{Map, Value as Json, json};

use super::collections;
use super::heap::{Grid, Object};
use super::library::functions;
use super::signature::signature;
use super::value::Value;
use super::vm::{Vm, hex};

type Answer = Result<Value, String>;

const NOTHING: Answer = Ok(Value::Na);
/// Cells a table can have.
const MAX_CELLS: usize = 10_000;
/// Points a polyline can have, as in the language.
const MAX_POINTS: usize = 10_000;

/// Kinds of drawings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    /// `line`
    Line,
    /// `label`
    Label,
    /// `box`
    Box,
    /// `linefill`
    Linefill,
    /// `polyline`
    Polyline,
    /// `table`
    Table,
}

impl Kind {
    /// Where the field `xloc` is, for the kinds that have one, and how many corners come first.
    fn anchor(self) -> (usize, usize) {
        match self {
            Self::Line => (4, 2),
            Self::Label => (3, 1),
            Self::Box => (8, 2),
            Self::Linefill | Self::Polyline | Self::Table => (usize::MAX, 0),
        }
    }
}

/// The bar number or the time of a `chart.point`, and its price.
fn corner(vm: &Vm<'_>, point: &Value, xloc: &Value) -> [Value; 2] {
    match vm.heap.get(point) {
        Some(Object::Record(fields)) if fields.len() == 3 => {
            let x = usize::from(&*xloc.str() != "bar_time");
            [fields[x].clone(), fields[2].clone()]
        }
        _ => [Value::Num(f64::NAN), Value::Num(f64::NAN)],
    }
}

/// Makes a drawing from its fields.
pub fn make(vm: &mut Vm<'_>, kind: Kind, fields: Vec<Value>) -> Answer {
    vm.heap.draw(kind, Object::Drawing(kind, fields))
}

/// Makes a drawing whose corners are given as points.
pub fn from_points(vm: &mut Vm<'_>, kind: Kind, args: &[Value]) -> Answer {
    let (xloc, corners) = kind.anchor();
    // The points stand for two fields each.
    let xloc = args[xloc - corners].clone();
    let mut fields = Vec::with_capacity(args.len() + corners);
    for point in &args[..corners] {
        fields.extend(corner(vm, point, &xloc));
    }
    fields.extend_from_slice(&args[corners..]);
    make(vm, kind, fields)
}

/// Sets fields of a drawing to the arguments after the first.
pub fn set(vm: &mut Vm<'_>, places: &[u8], args: &[Value]) -> Answer {
    if let Some(Object::Drawing(_, fields)) = vm.heap.get_mut(&args[0]) {
        for (place, value) in places.iter().zip(&args[1..]) {
            fields[usize::from(*place)] = value.clone();
        }
    }
    NOTHING
}

/// Moves a corner to a `chart.point`.
pub fn set_point(vm: &mut Vm<'_>, args: &[Value], places: [u8; 2]) -> Answer {
    let xloc = match vm.heap.get(&args[0]) {
        Some(Object::Drawing(kind, fields)) => fields[kind.anchor().0].clone(),
        _ => return NOTHING,
    };
    let [x, y] = corner(vm, &args[1], &xloc);
    set(vm, &places, &[args[0].clone(), x, y])
}

/// A field of a drawing, `na` when the drawing is gone.
pub fn get(vm: &Vm<'_>, id: &Value, place: u8) -> Value {
    match vm.heap.get(id) {
        Some(Object::Drawing(_, fields)) => fields[usize::from(place)].clone(),
        _ => Value::Na,
    }
}

/// Removes a drawing.
pub fn delete(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    if let Value::Ref(id) = args[0] {
        vm.heap.delete(id);
    }
    NOTHING
}

/// Draws the same again.
pub fn copy(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    match vm.heap.get(&args[0]) {
        Some(Object::Drawing(kind, fields)) => {
            let (kind, fields) = (*kind, fields.clone());
            make(vm, kind, fields)
        }
        _ => NOTHING,
    }
}

/// `line.get_price(id, x)`: where the line, carried on past its ends, stands on a bar.
pub fn line_price(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let Some(Object::Drawing(_, fields)) = vm.heap.get(&args[0]) else {
        return Ok(Value::Num(f64::NAN));
    };
    let [x1, y1, x2, y2] = [0, 1, 2, 3].map(|i| fields[i].num());
    Ok(Value::Num(if x1 == x2 {
        y1
    } else {
        y1 + (args[1].num() - x1) * (y2 - y1) / (x2 - x1)
    }))
}

/// `polyline.new(points, …)`. The points are copied, as in the language.
pub fn polyline(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    let Ok(points) = collections::array(vm, &args[0]).map(<[Value]>::to_vec) else {
        return NOTHING;
    };
    if points.len() > MAX_POINTS {
        return Err(format!("A polyline can have {MAX_POINTS} points"));
    }
    vm.burn(points.len())?;
    let path: Vec<Value> = points
        .iter()
        .flat_map(|point| corner(vm, point, &args[3]))
        .collect();
    let mut fields = args.to_vec();
    fields[0] = Value::Tuple(path.into());
    make(vm, Kind::Polyline, fields)
}

/// A small whole number, such as a column.
fn count(value: &Value) -> usize {
    // Saturates; NaN becomes 0.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let count = value.num() as usize;
    count
}

/// `table.new(…)`. A corner shows one table, so a new one takes the place of the old.
pub fn table(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    if count(&args[1]).saturating_mul(count(&args[2])) > MAX_CELLS {
        return Err(format!("A table can have {MAX_CELLS} cells"));
    }
    let same = vm.heap.shown(Kind::Table).find(|id| matches!(vm.heap.get(&Value::Ref(*id)), Some(Object::Grid(grid)) if grid.fields[0] == args[0]));
    if let Some(id) = same {
        vm.heap.delete(id);
    }
    let grid = Grid {
        fields: args.to_vec(),
        cells: BTreeMap::new(),
        merged: Vec::new(),
    };
    vm.heap.draw(Kind::Table, Object::Grid(Box::new(grid)))
}

fn grid<'a>(vm: &'a mut Vm<'_>, id: &Value) -> Option<&'a mut Grid> {
    match vm.heap.get_mut(id) {
        Some(Object::Grid(grid)) => Some(grid),
        _ => None,
    }
}

/// The place of a cell, row first.
fn cell_at(grid: &Grid, column: &Value, row: &Value) -> Result<(usize, usize), String> {
    let (columns, rows) = (count(&grid.fields[1]), count(&grid.fields[2]));
    let (c, r) = (column.num(), row.num());
    if !(c >= 0.0 && r >= 0.0 && c < columns as f64 && r < rows as f64) {
        return Err(format!(
            "There is no cell in column {c}, row {r}: the table has {columns} columns and {rows} rows, counted from 0"
        ));
    }
    Ok((count(row), count(column)))
}

/// `table.cell(id, column, row, …)`
pub fn cell(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    if let Some(grid) = grid(vm, &args[0]) {
        let at = cell_at(grid, &args[1], &args[2])?;
        grid.cells.insert(at, args[3..].to_vec());
    }
    NOTHING
}

/// Sets one property of a cell that is there.
pub fn set_cell(vm: &mut Vm<'_>, args: &[Value], place: usize) -> Answer {
    if let Some(grid) = grid(vm, &args[0]) {
        let at = cell_at(grid, &args[1], &args[2])?;
        match grid.cells.get_mut(&at) {
            Some(cell) => cell[place] = args[3].clone(),
            None => return Err("This cell is empty: fill it with table.cell() first".into()),
        }
    }
    NOTHING
}

/// Sets one property of a table.
pub fn set_table(vm: &mut Vm<'_>, args: &[Value], place: usize) -> Answer {
    if let Some(grid) = grid(vm, &args[0]) {
        grid.fields[place] = args[1].clone();
    }
    NOTHING
}

/// `table.clear(id, start_column, start_row, end_column, end_row)`
pub fn clear_cells(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    if let Some(grid) = grid(vm, &args[0]) {
        let end = |given: &Value, start: &Value| count(if given.is_na() { start } else { given });
        let (columns, rows) = (
            count(&args[1])..=end(&args[3], &args[1]),
            count(&args[2])..=end(&args[4], &args[2]),
        );
        grid.cells
            .retain(|(row, column), _| !(rows.contains(row) && columns.contains(column)));
        grid.merged
            .retain(|[column, row, ..]| !(rows.contains(row) && columns.contains(column)));
    }
    NOTHING
}

/// `table.merge_cells(id, start_column, start_row, end_column, end_row)`
pub fn merge_cells(vm: &mut Vm<'_>, args: &[Value]) -> Answer {
    if let Some(grid) = grid(vm, &args[0]) {
        cell_at(grid, &args[1], &args[2])?;
        cell_at(grid, &args[3], &args[4])?;
        let area = [1, 2, 3, 4].map(|i| count(&args[i]));
        if !grid.merged.contains(&area) {
            grid.merged.push(area);
        }
    }
    NOTHING
}

/// A value as the chart reads it.
fn json(value: &Value) -> Json {
    match value {
        Value::Na | Value::Ref(_) => Json::Null,
        Value::Num(x) => json!(x),
        Value::Bool(b) => json!(b),
        Value::Color(rgba) => json!(hex(*rgba)),
        Value::Str(text) => json!(&**text),
        Value::Tuple(items) => items.iter().map(json).collect(),
    }
}

/// Fields under the names the signature of `function` gives them, from parameter `skip` on.
fn named(function: &str, skip: usize, fields: &[Value]) -> Map<String, Json> {
    let params = functions(function)
        .first()
        .map(|i| &signature(*i).params[skip..])
        .unwrap_or_default();
    params
        .iter()
        .zip(fields)
        .map(|(param, value)| (param.name.to_owned(), json(value)))
        .collect()
}

/// Everything on the chart: `lines`, `labels`, `boxes`, `linefills`, `polylines` and `tables`,
/// each with the oldest first.
pub fn output(vm: &Vm<'_>) -> Json {
    let place = |id: u32| vm.heap.shown(Kind::Line).position(|line| line == id);
    let list = |kind: Kind, function: &str| -> Vec<Json> {
        vm.heap
            .shown(kind)
            .filter_map(|id| match vm.heap.get(&Value::Ref(id))? {
                Object::Drawing(Kind::Linefill, fields) => match (&fields[0], &fields[1]) {
                    // Lines go by their place in `lines`.
                    (Value::Ref(a), Value::Ref(b)) => Some(json!({ "line1": place(*a)?, "line2": place(*b)?, "color": json(&fields[2]) })),
                    _ => None,
                },
                Object::Drawing(_, fields) => Some(Json::Object(named(function, 0, fields))),
                Object::Grid(grid) => {
                    let mut table = named(function, 0, &grid.fields);
                    let cells = grid.cells.iter().map(|((row, column), fields)| {
                        let mut cell = named("table.cell", 3, fields);
                        cell.insert("row".into(), json!(row));
                        cell.insert("column".into(), json!(column));
                        Json::Object(cell)
                    });
                    table.insert("cells".into(), cells.collect());
                    table.insert("merged".into(), json!(grid.merged));
                    Some(Json::Object(table))
                }
                _ => None,
            })
            .collect()
    };
    json!({
        "lines": list(Kind::Line, "line.new"),
        "labels": list(Kind::Label, "label.new"),
        "boxes": list(Kind::Box, "box.new"),
        "linefills": list(Kind::Linefill, "linefill.new"),
        "polylines": list(Kind::Polyline, "polyline.new"),
        "tables": list(Kind::Table, "table.new"),
    })
}
