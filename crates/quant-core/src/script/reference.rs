//! The language as data, for the editor: what to suggest, and what to say about it.

use serde_json::{Value as Json, json};

use super::library::{CONSTANTS, FUNCTIONS, Fixed, Function, Run, Special, VARIABLES};
use super::parse::{KEYWORDS, STARTERS};
use super::signature::{Default, split};
use super::vm::hex;

/// `{keywords, types, functions, variables, constants}`. Functions list their overloads, each
/// with `params` and `returns` as text; the first with a description gives the function's. Functions that only explain why
/// they are missing are left out.
pub fn reference() -> Json {
    let mut functions: Vec<Json> = Vec::new();
    let mut last = "";
    for function in FUNCTIONS
        .iter()
        .filter(|f| !matches!(f.run, Run::Special(Special::Refused)))
    {
        let overload = json!({ "params": params(function), "returns": function.returns });
        if function.name == last
            && let Some(entry) = functions.last_mut()
        {
            if entry["doc"] == "" {
                entry["doc"] = json!(help(function));
            }
            if let Some(list) = entry["overloads"].as_array_mut() {
                list.push(overload);
            }
            continue;
        }
        last = function.name;
        functions
            .push(json!({ "name": function.name, "doc": help(function), "overloads": [overload] }));
    }
    let constants: Vec<Json> = CONSTANTS
        .iter()
        .map(|c| match c.value {
            Fixed::Color(rgba) => json!({ "name": c.name, "type": "color", "value": hex(rgba) }),
            Fixed::Str(text) => json!({ "name": c.name, "type": "string", "value": text }),
            Fixed::Int(n) => json!({ "name": c.name, "type": "int", "value": n }),
            Fixed::Num(x) => json!({ "name": c.name, "type": "float", "value": x }),
        })
        .collect();
    json!({
        "keywords": KEYWORDS.iter().chain(&STARTERS).filter(|word| !matches!(**word, "import" | "export" | "once")).collect::<Vec<_>>(),
        "types": ["int", "float", "bool", "color", "string", "line", "label", "box", "table", "linefill", "polyline", "chart.point", "array", "map"],
        "functions": functions,
        "variables": VARIABLES.iter().map(|v| json!({ "name": v.name, "type": v.ty, "doc": v.doc })).collect::<Vec<_>>(),
        "constants": constants,
    })
}

/// The parameters of a function as text, with the defaults a script writes by name
/// (`style = plot.style_line`) under that name.
fn params(function: &Function) -> String {
    let parts = split(function.params).into_iter().map(|part| {
        let part = part.trim();
        let named = part.split_once(" = ").and_then(|(param, default)| {
            let (name, _) = param.split_once(':')?;
            let constant = constant(function.name, name, Default::read(default))?;
            Some(format!("{param} = {constant}"))
        });
        named.unwrap_or_else(|| part.to_owned())
    });
    parts.collect::<Vec<_>>().join(", ")
}

/// The constant that stands for the default of a parameter.
fn constant(function: &str, param: &str, default: Default) -> Option<&'static str> {
    let of = function.split('.').next().unwrap_or(function);
    let family = match (of, param) {
        ("plot", "style") => "plot.style_",
        ("plot", "linestyle") => "plot.linestyle_",
        ("plotshape", "style") => "shape.",
        ("hline", "linestyle") => "hline.style_",
        ("label", "style") => "label.style_",
        (_, "style" | "line_style" | "border_style") => "line.style_",
        (_, "size" | "text_size") => "size.",
        (_, "textalign" | "text_halign" | "text_valign") => "text.align_",
        (_, "text_wrap") => "text.wrap_",
        (_, "text_formatting") => "text.format_",
        (_, "text_font_family") => "font.family_",
        (_, "location") => "location.",
        (_, "xloc") => "xloc.",
        (_, "yloc") => "yloc.",
        (_, "extend") => "extend.",
        (_, "display") => "display.",
        (_, "order") => "order.",
        (_, "gaps" | "lookahead") => "barmerge.",
        (_, "freq") => "alert.freq_",
        _ if matches!(default, Default::Color(_)) => "color.",
        _ => return None,
    };
    let same = |fixed: &Fixed| match (fixed, default) {
        (Fixed::Color(a), Default::Color(b)) => *a == b,
        (Fixed::Str(a), Default::Str(b)) => *a == b,
        (Fixed::Int(a), Default::Num(b)) => f64::from(*a) == b,
        _ => false,
    };
    let mut found = CONSTANTS
        .iter()
        .filter(|c| c.name.starts_with(family) && same(&c.value));
    found.next().map(|c| c.name)
}

/// What a function does. Setters, getters and the like say so by their names.
fn help(function: &Function) -> String {
    if !function.doc.is_empty() {
        return function.doc.to_owned();
    }
    let Some((of, action)) = function.name.rsplit_once('.') else {
        return format!(
            "The value as a {0}. `{0}(na)` is a {0} that is not there.",
            function.name
        );
    };
    let words = |name: &str| name.replace('_', " ");
    if let Some(kind) = action.strip_prefix("new_") {
        format!("The same as `array.new<{kind}>()`.")
    } else if let Some(field) = action.strip_prefix("cell_set_") {
        format!("Changes the {} of a cell.", words(field))
    } else if let Some(field) = action.strip_prefix("set_") {
        format!("Changes the {} of the {of}.", words(field))
    } else if let Some(field) = action.strip_prefix("get_") {
        format!("The {} of the {of}.", words(field))
    } else if action == "copy" {
        format!("A copy of the {of}.")
    } else {
        format!("Removes the {of} from the chart.")
    }
}
