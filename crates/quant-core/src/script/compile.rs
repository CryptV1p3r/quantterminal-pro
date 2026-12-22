//! Syntax tree to [`Program`]: finds out what every name means, checks types, and copies each
//! function of the script into the places that call it.
//!
//! The copying is what the language asks for: every written call of a function keeps variables and
//! histories of its own. It also lets a function without declared types take whatever it is given.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use super::ast::{
    Arm, BinOp, Block, EnumDecl, Expr, ExprKind, Function, Keep, Stmt, StmtKind, TypeDecl, TypeRef,
};
use super::library::{self, Fixed, Read};
use super::program::{Body, Count, Each, Ex, History, Program, St};
use super::signature::plain;
use super::types::{Enumeration, Record, Ty};
use super::value::Value;
use super::vm;
use super::{Diagnostic, Span};

/// Expressions after functions are copied into their calls. Beyond this a script is refused.
const MAX_NODES: usize = 400_000;
/// Nested expressions, counted through function calls.
const MAX_DEPTH: usize = 160;
/// Diagnostics after which nothing more is said.
const MAX_DIAGNOSTICS: usize = 100;

/// An expression with its type.
#[derive(Debug, Clone)]
pub struct Typed {
    /// What to run.
    pub ex: Ex,
    /// What it gives.
    pub ty: Ty,
}

impl Typed {
    /// With its type.
    pub fn new(ex: Ex, ty: Ty) -> Self {
        Self { ex, ty }
    }

    /// The outcome of something that was reported as wrong.
    pub fn unknown() -> Self {
        Self::new(Ex::Const(Value::Na), Ty::Unknown)
    }

    fn void() -> Self {
        Self::new(Ex::Const(Value::Na), Ty::Void)
    }
}

/// What happens to the value of a structure such as `if`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Use {
    /// Nothing.
    Ignored,
    /// It is the last thing a function does: given back when there is one.
    Last,
    /// It is needed.
    Needed,
}

/// What a name of the script stands for.
#[derive(Debug, Clone)]
enum What {
    /// A variable.
    Slot(usize),
    /// Something that never changes while the script runs.
    Fixed(Ex),
}

#[derive(Debug, Clone)]
struct Binding {
    what: What,
    ty: Ty,
}

/// A type of the script with where its defaults are written.
#[derive(Clone)]
struct Class {
    record: Rc<Record>,
    declared: Rc<TypeDecl>,
}

pub struct Compiler {
    pub(super) version: u32,
    pub(super) program: Program,
    diagnostics: Vec<Diagnostic>,
    scopes: Vec<HashMap<String, Binding>>,
    /// Scopes below this one, except the first, belong to callers.
    floor: usize,
    functions: HashMap<String, Vec<Rc<Function>>>,
    classes: HashMap<String, Class>,
    enums: HashMap<String, Rc<Enumeration>>,
    /// Functions being copied in, outermost first.
    inlining: Vec<*const Function>,
    called: HashSet<*const Function>,
    /// Names given a new value somewhere, for the script and each function being copied in.
    assigned: Vec<HashSet<String>>,
    nodes: usize,
    depth: usize,
    loops: usize,
    /// Inside something that does not run on every bar.
    pub(super) conditional: usize,
    /// Inside a block or function.
    pub(super) local: usize,
    /// The variable being declared, which names an input.
    pub(super) declaring: Option<String>,
    /// Whether the script has said `indicator(…)`.
    pub(super) named: bool,
}

/// Compiles a tree. `version` is what the script's first line says.
pub fn compile(tree: &Block, version: Option<u32>) -> (Program, Vec<Diagnostic>) {
    let version = version.unwrap_or(6);
    let mut compiler = Compiler {
        version,
        program: Program {
            version,
            ..Program::default()
        },
        diagnostics: Vec::new(),
        scopes: vec![HashMap::new()],
        floor: 1,
        functions: HashMap::new(),
        classes: HashMap::new(),
        enums: HashMap::new(),
        inlining: Vec::new(),
        called: HashSet::new(),
        assigned: vec![HashSet::new()],
        nodes: 0,
        depth: 0,
        loops: 0,
        conditional: 0,
        local: 0,
        declaring: None,
        named: false,
    };
    compiler.script(tree);
    // Types can hold themselves; without their fields nothing keeps them alive.
    for class in compiler.classes.values() {
        class.record.fields.borrow_mut().clear();
    }
    (compiler.program, compiler.diagnostics)
}

/// The names a block gives new values to, in nested blocks too.
fn assigned_names(block: &Block, names: &mut HashSet<String>) {
    fn target(e: &Expr, names: &mut HashSet<String>) {
        if let ExprKind::Name(name) = &e.kind {
            names.insert(name.clone());
        }
    }
    fn expr(e: &Expr, names: &mut HashSet<String>) {
        match &e.kind {
            ExprKind::If(_, then, other) => {
                assigned_names(then, names);
                if let Some(other) = other {
                    assigned_names(other, names);
                }
            }
            ExprKind::Switch(_, arms) => {
                arms.iter().for_each(|arm| assigned_names(&arm.body, names))
            }
            ExprKind::For { body, .. }
            | ExprKind::ForIn { body, .. }
            | ExprKind::While(_, body) => assigned_names(body, names),
            _ => {}
        }
    }
    for stmt in block {
        match &stmt.kind {
            StmtKind::Assign(to, _, value) => {
                target(to, names);
                expr(value, names);
            }
            StmtKind::Declare { value, .. }
            | StmtKind::Unpack(_, value)
            | StmtKind::Expr(value) => expr(value, names),
            _ => {}
        }
    }
}

/// Edits between two words, for suggestions.
fn distance(a: &str, b: &str) -> usize {
    let b: Vec<char> = b.chars().collect();
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, x) in a.chars().enumerate() {
        let mut corner = row[0];
        row[0] = i + 1;
        for (j, y) in b.iter().enumerate() {
            let change = corner + usize::from(x != *y);
            corner = row[j + 1];
            row[j + 1] = change.min(corner + 1).min(row[j] + 1);
        }
    }
    row[b.len()]
}

/// `a.b.c` as one name, when it is nothing but names.
fn dotted(e: &Expr) -> Option<String> {
    match &e.kind {
        ExprKind::Name(name) => Some(name.clone()),
        ExprKind::Member(of, name, _) => dotted(of).map(|of| format!("{of}.{name}")),
        _ => None,
    }
}

/// The first name of `a.b.c`.
fn root(e: &Expr) -> Option<&str> {
    match &e.kind {
        ExprKind::Name(name) => Some(name),
        ExprKind::Member(of, ..) => root(of),
        _ => None,
    }
}

impl Compiler {
    /// Reports a problem, once per place.
    pub(super) fn report(&mut self, diagnostic: Diagnostic) {
        if self.diagnostics.len() < MAX_DIAGNOSTICS && !self.diagnostics.contains(&diagnostic) {
            self.diagnostics.push(diagnostic);
        }
    }

    /// Reports an error.
    pub(super) fn error(&mut self, message: impl Into<String>, span: Span) -> Typed {
        self.report(Diagnostic::error(message, span));
        Typed::unknown()
    }

    /// Reports something that is allowed but probably not meant.
    pub(super) fn warn(&mut self, message: impl Into<String>, span: Span) {
        self.report(Diagnostic::warning(message, span));
    }

    /// Whether anything stops the script from running.
    fn failed(&self) -> bool {
        self.diagnostics
            .iter()
            .any(|d| d.severity == super::Severity::Error)
    }

    fn script(&mut self, tree: &Block) {
        self.declarations(tree);
        let mut assigned = HashSet::new();
        assigned_names(tree, &mut assigned);
        self.assigned[0] = assigned;
        for stmt in tree {
            if let Some(st) = self.statement(stmt) {
                self.program.body.run.push(st);
            }
        }
        if !self.named && !self.failed() {
            let first = tree.first().map_or(Span::default(), |s| s.span);
            self.report(Diagnostic::error(
                "A script needs a line such as indicator(\"My indicator\")",
                first,
            ));
        }
        self.unused_functions(tree);
    }

    /// Checks functions nobody calls, so that mistakes in them show while they are written.
    fn unused_functions(&mut self, tree: &Block) {
        for stmt in tree {
            let StmtKind::Function(function) = &stmt.kind else {
                continue;
            };
            if self.called.contains(&Rc::as_ptr(function)) {
                continue;
            }
            let (slots, sites, requests) = (
                self.program.slots.len(),
                self.program.sites,
                self.program.requests,
            );
            let args = function
                .params
                .iter()
                .map(|p| {
                    Typed::new(
                        Ex::Const(Value::Na),
                        p.ty.as_ref().map_or(Ty::Unknown, |ty| self.type_ref(ty)),
                    )
                })
                .collect();
            self.copy_in(function, args, stmt.span);
            self.program.slots.truncate(slots);
            (self.program.sites, self.program.requests) = (sites, requests);
        }
    }

    // --- Declarations ---------------------------------------------------------------------------

    /// Functions, types and enumerations are known everywhere, also above their declaration.
    fn declarations(&mut self, tree: &Block) {
        for stmt in tree {
            match &stmt.kind {
                StmtKind::Enum(declared) => self.enumeration(declared),
                StmtKind::Type(declared) => {
                    let (name, span) = &declared.name;
                    if self.classes.contains_key(name) || plain(name).is_some() {
                        self.error(format!("There is a type called {name} already"), *span);
                        continue;
                    }
                    let record = Rc::new(Record {
                        name: name.clone(),
                        fields: Vec::new().into(),
                    });
                    self.classes.insert(
                        name.clone(),
                        Class {
                            record,
                            declared: declared.clone(),
                        },
                    );
                }
                StmtKind::Function(function) => self
                    .functions
                    .entry(function.name.0.clone())
                    .or_default()
                    .push(function.clone()),
                _ => {}
            }
        }
        for stmt in tree {
            let StmtKind::Type(declared) = &stmt.kind else {
                continue;
            };
            let fields: Vec<(String, Ty)> = declared
                .fields
                .iter()
                .map(|field| {
                    (
                        field.name.0.clone(),
                        field
                            .ty
                            .as_ref()
                            .map_or(Ty::Unknown, |ty| self.type_ref(ty)),
                    )
                })
                .collect();
            for (i, field) in declared.fields.iter().enumerate() {
                if fields[..i].iter().any(|(name, _)| *name == field.name.0) {
                    self.error(
                        format!(
                            "{} has a field called {} already",
                            declared.name.0, field.name.0
                        ),
                        field.name.1,
                    );
                }
            }
            if let Some(class) = self.classes.get(&declared.name.0) {
                *class.record.fields.borrow_mut() = fields;
            }
        }
    }

    fn enumeration(&mut self, declared: &EnumDecl) {
        let (name, span) = &declared.name;
        if self.enums.contains_key(name) {
            self.error(format!("There is an enum called {name} already"), *span);
            return;
        }
        self.enums.insert(
            name.clone(),
            Rc::new(Enumeration {
                name: name.clone(),
                members: declared.members.clone(),
            }),
        );
    }

    /// The type a [`TypeRef`] names.
    pub(super) fn type_ref(&mut self, written: &TypeRef) -> Ty {
        let args: Vec<Ty> = written.args.iter().map(|arg| self.type_ref(arg)).collect();
        match (written.name.as_str(), &args[..]) {
            ("array", [of]) => return Ty::Array(Rc::new(of.clone())),
            ("map", [key, value]) => return Ty::Map(Rc::new((key.clone(), value.clone()))),
            ("matrix", _) => {
                self.error("Matrices are not available here yet", written.span);
                return Ty::Unknown;
            }
            ("array" | "map", _) => {
                self.error(
                    format!(
                        "Write what it holds: {}",
                        if written.name == "map" {
                            "map<string, float>"
                        } else {
                            "array<float>"
                        }
                    ),
                    written.span,
                );
                return Ty::Unknown;
            }
            (name, []) => {
                if let Some(ty) = plain(name) {
                    return ty;
                }
                if let Some(class) = self.classes.get(name) {
                    return Ty::Record(class.record.clone());
                }
                if let Some(members) = self.enums.get(name) {
                    return Ty::Enum(members.clone());
                }
            }
            _ => {}
        }
        let known = ["int", "float", "bool", "color", "string"].map(String::from);
        let hint = self.suggestion(
            &written.name,
            known
                .into_iter()
                .chain(self.classes.keys().cloned())
                .chain(self.enums.keys().cloned()),
        );
        self.error(
            format!("There is no type called {}{hint}", written.name),
            written.span,
        );
        Ty::Unknown
    }

    /// `. Did you mean x?`, when something is close.
    pub(super) fn suggestion(&self, name: &str, known: impl Iterator<Item = String>) -> String {
        let short = name.to_lowercase();
        let near = known
            .map(|k| (distance(&short, &k.to_lowercase()), k))
            .filter(|(d, k)| *d <= 1 + k.chars().count().min(short.chars().count()) / 5)
            .min();
        near.map_or(String::new(), |(_, k)| format!(". Did you mean {k}?"))
    }

    // --- Names ----------------------------------------------------------------------------------

    pub(super) fn slot(&mut self) -> usize {
        self.program.slots.push(History::None);
        self.program.slots.len() - 1
    }

    pub(super) fn site(&mut self) -> usize {
        self.program.sites += 1;
        self.program.sites - 1
    }

    /// Keeps the history of a slot from now on.
    fn track(&mut self, slot: usize, ty: &Ty) {
        let kind = match ty {
            ty if ty.is_numeric_value() => History::Numbers,
            Ty::Bool if self.version >= 6 => History::Truths,
            _ => History::Values,
        };
        let history = &mut self.program.slots[slot];
        *history = if *history == History::None || *history == kind {
            kind
        } else {
            History::Values
        };
    }

    /// The scope a name of the script is found in.
    fn find(&self, name: &str) -> Option<usize> {
        (self.floor..self.scopes.len())
            .rev()
            .chain([0])
            .find(|i| self.scopes[*i].contains_key(name))
    }

    fn bind(&mut self, name: &(String, Span), what: What, ty: Ty) {
        let scope = self.scopes.len() - 1;
        if self.scopes[scope].contains_key(&name.0) {
            self.error(
                format!(
                    "{0} is there already. To give it a new value, write {0} := …",
                    name.0
                ),
                name.1,
            );
        }
        self.scopes[scope].insert(name.0.clone(), Binding { what, ty });
    }

    fn names(&self) -> impl Iterator<Item = String> {
        (self.floor..self.scopes.len())
            .chain([0])
            .flat_map(|i| self.scopes[i].keys().cloned())
    }

    /// What a name means when it is read.
    fn name(&mut self, name: &str, span: Span) -> Typed {
        if let Some(scope) = self.find(name) {
            let binding = &self.scopes[scope][name];
            let ex = match &binding.what {
                What::Slot(slot) => Ex::Slot(*slot),
                What::Fixed(ex) => ex.clone(),
            };
            return Typed::new(ex, binding.ty.clone());
        }
        if name == "na" {
            return Typed::new(Ex::Const(Value::Na), Ty::Na);
        }
        if let Some(found) = self.library_name(name) {
            return found;
        }
        if self.version <= 4 {
            let new = library::OLD_NAMES
                .iter()
                .find(|(old, _)| *old == name)
                .map(|(_, new)| (*new).to_owned());
            let guesses = [
                format!("ta.{name}"),
                format!("color.{name}"),
                format!("plot.style_{name}"),
                name.replacen("input.", "input_", 1),
            ];
            for new in new.into_iter().chain(guesses) {
                if let Some(found) = self.library_name(&new) {
                    return found;
                }
            }
            if let Some(kind) = name
                .strip_prefix("input.")
                .or(Some(name))
                .filter(|k| OLD_INPUTS.contains(k))
            {
                return Typed::new(Ex::Const(Value::text(kind.to_owned())), Ty::Str);
            }
        }
        if let Some((_, reason)) = library::MISSING
            .iter()
            .find(|(start, _)| name.starts_with(start))
        {
            return self.error(*reason, span);
        }
        if !library::functions(name).is_empty() || self.functions.contains_key(name) {
            return self.error(format!("{name} is a function: write {name}(…)"), span);
        }
        if self.classes.contains_key(name) || self.enums.contains_key(name) {
            return self.error(format!("{name} is a type, not a value"), span);
        }
        if library::is_namespace(name) {
            return self.error(
                format!("{name} needs a name after it, such as {name}.…"),
                span,
            );
        }
        let library = library::VARIABLES
            .iter()
            .map(|v| v.name)
            .chain(library::CONSTANTS.iter().map(|c| c.name))
            .map(String::from);
        let hint = self.suggestion(name, self.names().chain(library));
        self.error(format!("There is nothing called {name}{hint}"), span)
    }

    fn library_name(&mut self, name: &str) -> Option<Typed> {
        if let Some(variable) = library::variable(name) {
            let ty = plain(variable.ty).unwrap_or_else(|| super::signature::array_of(variable.ty));
            let ex = match variable.read {
                Read::Bar(field) => Ex::Bar(field),
                Read::Site(_) => Ex::Read(variable.read, self.site()),
                Read::Host(_) => Ex::Read(variable.read, 0),
            };
            return Some(Typed::new(ex, ty));
        }
        let constant = library::constant(name)?;
        let (value, ty) = match constant.value {
            Fixed::Str(text) => (Value::text(text), Ty::Str),
            Fixed::Num(x) => (Value::Num(x), Ty::Float),
            Fixed::Int(n) => (Value::Num(f64::from(n)), Ty::Int),
            Fixed::Color(rgba) => (Value::Color(self.shade(name, rgba)), Ty::Color),
        };
        Some(Typed::new(Ex::Const(value), ty))
    }

    /// Four colours were changed in version 6.
    fn shade(&self, name: &str, rgba: u32) -> u32 {
        match name {
            _ if self.version >= 6 => rgba,
            "color.red" => 0xFF52_52FF,
            "color.teal" => 0x0089_7BFF,
            "color.yellow" => 0xFFEB_3BFF,
            _ => rgba,
        }
    }

    // --- Statements -----------------------------------------------------------------------------

    /// Compiles statements in a scope of their own. With `value`, the last one gives the block's.
    pub(super) fn block(&mut self, block: &Block, value: Use) -> (Body, Ty) {
        self.scopes.push(HashMap::new());
        self.local += 1;
        let answer = self.statements(block, value);
        self.local -= 1;
        self.scopes.pop();
        answer
    }

    fn statements(&mut self, block: &Block, value: Use) -> (Body, Ty) {
        let mut body = Body::default();
        let mut ty = Ty::Void;
        for (i, stmt) in block.iter().enumerate() {
            if value == Use::Ignored || i + 1 < block.len() {
                body.run.extend(self.statement(stmt));
                continue;
            }
            let last = match &stmt.kind {
                StmtKind::Expr(e) => self.structure(e, value),
                _ => {
                    body.run.extend(self.statement(stmt));
                    match &stmt.kind {
                        StmtKind::Declare { name, .. } => self.name(&name.0, name.1),
                        StmtKind::Assign(target, ..) => self.expr(target),
                        StmtKind::Unpack(names, _) => {
                            let items: Vec<Typed> = names
                                .iter()
                                .filter(|(n, _)| n != "_")
                                .map(|(n, span)| self.name(n, *span))
                                .collect();
                            let ty = Ty::Tuple(items.iter().map(|t| t.ty.clone()).collect());
                            Typed::new(Ex::Tuple(items.into_iter().map(|t| t.ex).collect()), ty)
                        }
                        _ => Typed::void(),
                    }
                }
            };
            ty = last.ty;
            if matches!(ty, Ty::Void) {
                body.run.push(St::Do(last.ex));
            } else {
                body.value = Some(last.ex);
            }
        }
        (body, ty)
    }

    fn statement(&mut self, stmt: &Stmt) -> Option<St> {
        match &stmt.kind {
            StmtKind::Declare {
                keep,
                ty,
                name,
                value,
            } => self.declare(*keep, ty.as_ref(), name, value),
            StmtKind::Unpack(names, value) => Some(self.unpack(names, value)),
            StmtKind::Assign(target, op, value) => self.assign(target, *op, value),
            StmtKind::Expr(e) => Some(St::Do(self.structure(e, Use::Ignored).ex)),
            StmtKind::Break | StmtKind::Continue if self.loops == 0 => {
                self.error("This only works inside a loop", stmt.span);
                None
            }
            StmtKind::Break => Some(St::Break),
            StmtKind::Continue => Some(St::Continue),
            StmtKind::Import => {
                self.error("Libraries of other authors cannot be read here. Paste the functions you need into the script", stmt.span);
                None
            }
            StmtKind::Function(_) | StmtKind::Type(_) | StmtKind::Enum(_) => {
                if self.local > 0 {
                    self.error("Functions and types are declared at the start of a line, outside of blocks", stmt.span);
                }
                None
            }
        }
    }

    /// Makes `value` fit something of type `wanted`, or reports that it does not.
    pub(super) fn fit(&mut self, value: Typed, wanted: &Ty, what: &str, span: Span) -> Ex {
        match (wanted, &value.ty) {
            (Ty::Int, Ty::Float) => {
                if self.version >= 6 {
                    self.warn(format!("{what} is a whole number: what stands after the decimal point is dropped. Say so with int(…) or math.round(…)"), span);
                }
                Ex::Whole(Box::new(value.ex))
            }
            (Ty::Bool, Ty::Int | Ty::Float) if self.version < 6 => truth(value.ex),
            (Ty::Bool, Ty::Na) if self.version < 6 => value.ex,
            (Ty::Color, Ty::Unknown) | (Ty::Unknown, _) => value.ex,
            _ if wanted.accepts(&value.ty) => match value.ex {
                Ex::Const(Value::Na) if wanted.is_numeric_value() => {
                    Ex::Const(Value::Num(f64::NAN))
                }
                ex => ex,
            },
            (Ty::Bool, Ty::Na) => {
                self.error(format!("{what} is true or false, it cannot be na"), span);
                value.ex
            }
            (Ty::Bool, Ty::Int | Ty::Float) => {
                self.error(format!("{what} is true or false. Compare the number with something, for example x != 0"), span);
                value.ex
            }
            _ => {
                self.error(
                    format!(
                        "{what} should be {}, but this is {}",
                        article(wanted),
                        article(&value.ty)
                    ),
                    span,
                );
                value.ex
            }
        }
    }

    fn declare(
        &mut self,
        keep: Keep,
        ty: Option<&TypeRef>,
        name: &(String, Span),
        value: &Expr,
    ) -> Option<St> {
        let declared = ty.map(|ty| self.type_ref(ty));
        self.declaring = Some(name.0.clone());
        let first = self.structure(value, Use::Needed);
        self.declaring = None;
        if matches!(first.ty, Ty::Void) {
            self.error(
                format!("{} gets no value: this gives nothing", name.0),
                value.span,
            );
            self.bind(name, What::Fixed(Ex::Const(Value::Na)), Ty::Unknown);
            return Some(St::Do(first.ex));
        }
        let (ex, ty) = match declared {
            Some(ty) => (self.fit(first, &ty, &name.0, value.span), ty),
            None => (first.ex, first.ty),
        };
        let changes = self
            .assigned
            .last()
            .is_some_and(|names| names.contains(&name.0));
        if !changes && is_fixed(&ex) {
            self.bind(name, What::Fixed(ex), ty);
            return None;
        }
        let slot = self.slot();
        self.bind(name, What::Slot(slot), ty);
        Some(match keep {
            Keep::Bar => St::Set(slot, ex),
            Keep::Var => St::Init(slot, ex),
        })
    }

    fn unpack(&mut self, names: &[(String, Span)], value: &Expr) -> St {
        let from = self.structure(value, Use::Needed);
        let types: Vec<Ty> = match &from.ty {
            Ty::Tuple(items) if items.len() == names.len() => items.to_vec(),
            Ty::Tuple(items) => {
                self.error(
                    format!(
                        "This gives {} values, but there are {} names",
                        items.len(),
                        names.len()
                    ),
                    value.span,
                );
                vec![Ty::Unknown; names.len()]
            }
            Ty::Unknown => vec![Ty::Unknown; names.len()],
            other => {
                let message = format!("This gives {}, not several values", article(other));
                self.error(message, value.span);
                vec![Ty::Unknown; names.len()]
            }
        };
        let slots = names
            .iter()
            .zip(types)
            .map(|(name, ty)| {
                (name.0 != "_").then(|| {
                    let slot = self.slot();
                    self.bind(name, What::Slot(slot), ty);
                    slot
                })
            })
            .collect();
        St::Unpack(slots, from.ex)
    }

    fn assign(&mut self, target: &Expr, op: Option<BinOp>, value: &Expr) -> Option<St> {
        let mut new = self.structure(value, Use::Needed);
        if matches!(new.ty, Ty::Void) {
            self.error("This gives no value", value.span);
            return None;
        }
        if let Some(op) = op {
            let old = self.expr(target);
            let span = Span {
                start: target.span.start,
                end: value.span.end,
            };
            new = self.binary(op, old, new, span);
        }
        match &target.kind {
            ExprKind::Name(name) => {
                let Some(scope) = self.find(name) else {
                    if library::variable(name).is_some() {
                        self.error(
                            format!("{name} belongs to the language and cannot be changed"),
                            target.span,
                        );
                    } else {
                        let hint = self.suggestion(name, self.names());
                        self.error(format!("{name} has to be declared before it gets a new value: {name} = …{hint}"), target.span);
                    }
                    return None;
                };
                if scope == 0 && !self.inlining.is_empty() {
                    self.error(format!("A function cannot change {name}, which is declared outside of it. Return the new value instead"), target.span);
                    return None;
                }
                let binding = self.scopes[scope][name].clone();
                let What::Slot(slot) = binding.what else {
                    self.error(format!("{name} cannot be changed"), target.span);
                    return None;
                };
                let ex = match (&binding.ty, &new.ty) {
                    (Ty::Na, _) => {
                        self.retype(scope, name, new.ty.clone());
                        new.ex
                    }
                    (Ty::Int, Ty::Float) => {
                        self.warn(format!("{name} was declared as a whole number. Declare it as float {name} = … if it can have decimals"), target.span);
                        self.retype(scope, name, Ty::Float);
                        new.ex
                    }
                    (old, _) => {
                        let old = old.clone();
                        self.fit(new, &old, name, value.span)
                    }
                };
                Some(St::Set(slot, ex))
            }
            ExprKind::Member(of, field, field_span) => {
                let of = self.expr(of);
                let (index, ty) = self.field(&of.ty, field, *field_span)?;
                let ex = self.fit(new, &ty, field, value.span);
                Some(St::SetField(
                    Ex::At(target.span, Box::new(of.ex)),
                    index,
                    ex,
                ))
            }
            ExprKind::Index(..) => {
                self.error("Values of earlier bars cannot be changed. Elements of an array are changed with array.set()", target.span);
                None
            }
            _ => {
                self.error(
                    "Only a variable or a field can get a new value",
                    target.span,
                );
                None
            }
        }
    }

    fn retype(&mut self, scope: usize, name: &str, ty: Ty) {
        if let Some(binding) = self.scopes[scope].get_mut(name) {
            binding.ty = ty;
        }
    }

    /// The place and the type of a field.
    fn field(&mut self, of: &Ty, name: &str, span: Span) -> Option<(usize, Ty)> {
        match of {
            Ty::Record(record) => {
                let found = record.fields.borrow().iter().position(|(n, _)| n == name);
                if let Some(i) = found {
                    return Some((i, record.fields.borrow()[i].1.clone()));
                }
                let fields: Vec<String> = record
                    .fields
                    .borrow()
                    .iter()
                    .map(|(n, _)| n.clone())
                    .collect();
                let hint = self.suggestion(name, fields.into_iter());
                self.error(
                    format!("{} has no field called {name}{hint}", record.name),
                    span,
                );
            }
            Ty::Point => match name {
                "time" => return Some((0, Ty::Int)),
                "index" => return Some((1, Ty::Int)),
                "price" => return Some((2, Ty::Float)),
                _ => {
                    self.error("A chart.point has the fields time, index and price", span);
                }
            },
            Ty::Unknown => {}
            other => {
                let message = format!("There is no field {name} on {}", article(other));
                self.error(message, span);
            }
        }
        None
    }

    // --- Expressions ----------------------------------------------------------------------------

    /// An expression that has to give a value.
    pub(super) fn expr(&mut self, e: &Expr) -> Typed {
        let typed = self.structure(e, Use::Needed);
        if matches!(typed.ty, Ty::Void) {
            return self.error("This gives no value", e.span);
        }
        typed
    }

    /// Any expression. Without `value`, what a structure gives is not used.
    fn structure(&mut self, e: &Expr, value: Use) -> Typed {
        self.nodes += 1;
        if self.nodes > MAX_NODES || self.depth >= MAX_DEPTH {
            let message = if self.nodes > MAX_NODES {
                "The script is too large once its functions are copied into every place that calls them"
            } else {
                "Too many calls and brackets inside each other"
            };
            return self.error(message, e.span);
        }
        self.depth += 1;
        let typed = self.kind(e, value);
        self.depth -= 1;
        typed
    }

    fn kind(&mut self, e: &Expr, value: Use) -> Typed {
        let span = e.span;
        match &e.kind {
            ExprKind::Num(x, whole) => Typed::new(
                Ex::Const(Value::Num(*x)),
                if *whole { Ty::Int } else { Ty::Float },
            ),
            ExprKind::Str(text) => Typed::new(Ex::Const(Value::text(text.as_str())), Ty::Str),
            ExprKind::Bool(b) => Typed::new(Ex::Const(Value::Bool(*b)), Ty::Bool),
            ExprKind::Color(rgba) => Typed::new(Ex::Const(Value::Color(*rgba)), Ty::Color),
            ExprKind::Name(name) => self.name(name, span),
            ExprKind::Member(of, name, name_span) => self.member(e, of, name, *name_span),
            ExprKind::Call {
                callee,
                types,
                args,
            } => self.call(callee, types, args, span),
            ExprKind::Index(of, back) => self.history(of, back, span),
            ExprKind::Neg(of) | ExprKind::Plus(of) => {
                let x = self.expr(of);
                if !x.ty.is_number() && !matches!(x.ty, Ty::Unknown | Ty::Na) {
                    return self.error(
                        format!(
                            "A sign goes before a number, but this is {}",
                            article(&x.ty)
                        ),
                        span,
                    );
                }
                match (&e.kind, x.ex) {
                    (ExprKind::Plus(_), ex) => Typed::new(ex, x.ty),
                    (_, Ex::Const(v)) => Typed::new(Ex::Const(Value::Num(-v.num())), x.ty),
                    (_, ex) => Typed::new(Ex::Neg(Box::new(ex)), x.ty),
                }
            }
            ExprKind::Not(of) => {
                let x = self.condition(of);
                Typed::new(
                    if let Ex::Const(v) = x {
                        Ex::Const(Value::Bool(!v.truth()))
                    } else {
                        Ex::Not(Box::new(x))
                    },
                    Ty::Bool,
                )
            }
            ExprKind::Binary(op @ (BinOp::And | BinOp::Or), a, b) => {
                self.logic(*op == BinOp::Or, a, b)
            }
            ExprKind::Binary(op, a, b) => {
                let (a, b) = (self.expr(a), self.expr(b));
                self.binary(*op, a, b, span)
            }
            ExprKind::Ternary(when, a, b) => self.ternary(when, a, b, span),
            ExprKind::Tuple(items) => {
                let items: Vec<Typed> = items.iter().map(|item| self.expr(item)).collect();
                let ty = Ty::Tuple(items.iter().map(|t| t.ty.clone()).collect());
                Typed::new(Ex::Tuple(items.into_iter().map(|t| t.ex).collect()), ty)
            }
            ExprKind::If(when, then, other) => self.if_(when, then, other.as_ref(), value, span),
            ExprKind::Switch(on, arms) => self.switch(on.as_deref(), arms, value, span),
            ExprKind::For { .. } | ExprKind::ForIn { .. } | ExprKind::While(..) => {
                let repeated = match &e.kind {
                    ExprKind::For {
                        name,
                        from,
                        to,
                        by,
                        body,
                    } => self.count(name, from, to, by.as_deref(), body, value),
                    ExprKind::ForIn {
                        index,
                        item,
                        of,
                        body,
                    } => self.each(index.as_ref(), item, of, body, value),
                    ExprKind::While(when, body) => {
                        let when = self.condition(when);
                        let (body, ty) = self.repeated(body, value, &[]);
                        Typed::new(Ex::While(Box::new(when), Box::new(body)), ty)
                    }
                    _ => Typed::unknown(),
                };
                Typed::new(Ex::At(span, Box::new(repeated.ex)), repeated.ty)
            }
        }
    }

    /// `of.name`: a name of the library or an enumeration, or a field of a value.
    fn member(&mut self, e: &Expr, of: &Expr, name: &str, name_span: Span) -> Typed {
        if root(e).is_some_and(|root| self.find(root).is_none()) {
            let full = dotted(e).unwrap_or_default();
            if let ExprKind::Name(first) = &of.kind
                && let Some(members) = self.enums.get(first).cloned()
            {
                if let Some(i) = members.members.iter().position(|(m, _)| m == name) {
                    return Typed::new(Ex::Const(Value::Num(i as f64)), Ty::Enum(members));
                }
                let hint = self.suggestion(name, members.members.iter().map(|(m, _)| m.clone()));
                return self.error(
                    format!("{first} has no member called {name}{hint}"),
                    name_span,
                );
            }
            return self.name(&full, e.span);
        }
        let of = self.expr(of);
        match self.field(&of.ty, name, name_span) {
            Some((i, ty)) => {
                Typed::new(Ex::At(e.span, Box::new(Ex::Field(Box::new(of.ex), i))), ty)
            }
            None => Typed::unknown(),
        }
    }

    /// `of[back]`
    fn history(&mut self, of: &Expr, back: &Expr, span: Span) -> Typed {
        let x = self.expr(of);
        let n = self.expr(back);
        let n = self.fit(n, &Ty::Int, "The number of bars back", back.span);
        if let Ex::Const(v) = &n
            && v.num() < 0.0
        {
            return self.error("Bars that have not come yet cannot be read", back.span);
        }
        if matches!(x.ty, Ty::Tuple(_)) {
            return self.error("Give the values names first, then read their history", span);
        }
        Typed::new(self.back(x.ex, &x.ty, n, span), x.ty)
    }

    /// `ex` as it was `n` bars ago.
    pub(super) fn back(&mut self, ex: Ex, ty: &Ty, n: Ex, span: Span) -> Ex {
        let n = Box::new(n);
        let past = match ex {
            ex @ Ex::Const(_) => return ex,
            Ex::Bar(field) => Ex::BarBack(field, n),
            Ex::Slot(slot) => {
                self.track(slot, ty);
                Ex::SlotBack(slot, n)
            }
            ex => {
                let slot = self.slot();
                self.track(slot, ty);
                Ex::Past(slot, Box::new(ex), n)
            }
        };
        Ex::At(span, Box::new(past))
    }

    /// An expression used as a condition.
    pub(super) fn condition(&mut self, e: &Expr) -> Ex {
        let x = self.expr(e);
        self.fit(x, &Ty::Bool, "A condition", e.span)
    }

    /// Runs `inside` as something that does not happen on every bar, unless `when` never changes.
    fn sometimes<T>(&mut self, when: &Ex, inside: impl FnOnce(&mut Self) -> T) -> T {
        let extra = usize::from(!is_fixed(when));
        self.conditional += extra;
        let answer = inside(self);
        self.conditional -= extra;
        answer
    }

    fn logic(&mut self, or: bool, a: &Expr, b: &Expr) -> Typed {
        let a = self.condition(a);
        let lazy = self.version >= 6;
        let b = if lazy {
            self.sometimes(&a, |c| c.condition(b))
        } else {
            self.condition(b)
        };
        let ex = match (&a, &b) {
            (Ex::Const(v), _) if v.truth() == or && lazy => Ex::Const(Value::Bool(or)),
            (Ex::Const(v), _) if v.truth() != or => b,
            _ if !lazy => Ex::Both(Box::new(a), Box::new(b), or),
            _ if or => Ex::Or(Box::new(a), Box::new(b)),
            _ => Ex::And(Box::new(a), Box::new(b)),
        };
        Typed::new(ex, Ty::Bool)
    }

    /// Arithmetic, order and equality.
    pub(super) fn binary(&mut self, op: BinOp, a: Typed, b: Typed, span: Span) -> Typed {
        use BinOp::{Add, Div, Eq, Ne};
        if matches!(op, Eq | Ne) {
            return self.equality(op == Ne, a, b, span);
        }
        let text = |t: &Ty| matches!(t, Ty::Str);
        if op == Add && (text(&a.ty) || text(&b.ty)) {
            let ok = |t: &Ty| matches!(t, Ty::Str | Ty::Unknown | Ty::Na);
            if !ok(&a.ty) || !ok(&b.ty) {
                let other = if text(&a.ty) { &b.ty } else { &a.ty };
                return self.error(
                    format!(
                        "Text can only be joined with text, but this is {}: use str.tostring(…)",
                        article(other)
                    ),
                    span,
                );
            }
            let ex = match (&a.ex, &b.ex) {
                (Ex::Const(a), Ex::Const(b)) => {
                    Ex::Const(Value::text(format!("{}{}", a.str(), b.str())))
                }
                _ => Ex::Concat(Box::new(a.ex), Box::new(b.ex)),
            };
            return Typed::new(ex, Ty::Str);
        }
        for side in [&a.ty, &b.ty] {
            if !side.is_number() && !matches!(side, Ty::Unknown | Ty::Na) {
                return self.error(
                    format!(
                        "{} works with numbers, but this is {}",
                        op.text(),
                        article(side)
                    ),
                    span,
                );
            }
        }
        let whole = matches!((&a.ty, &b.ty), (Ty::Int, Ty::Int));
        let order = !matches!(
            op,
            BinOp::Add | BinOp::Sub | BinOp::Mul | BinOp::Div | BinOp::Rem
        );
        let fixed = matches!((&a.ex, &b.ex), (Ex::Const(_), Ex::Const(_)));
        let quotient = op == Div && whole && fixed && self.version < 6;
        let ty = match () {
            () if order => Ty::Bool,
            () if whole && (op != Div || quotient) => Ty::Int,
            () => Ty::Float,
        };
        let ex = match (&a.ex, &b.ex) {
            (Ex::Const(x), Ex::Const(y)) => Ex::Const(match vm::math(op, x.num(), y.num()) {
                Value::Num(x) if quotient => Value::Num(libm::trunc(x)),
                value => value,
            }),
            _ => Ex::Math(op, Box::new(a.ex), Box::new(b.ex)),
        };
        Typed::new(ex, ty)
    }

    fn equality(&mut self, not: bool, a: Typed, b: Typed, span: Span) -> Typed {
        if matches!(a.ty, Ty::Na) || matches!(b.ty, Ty::Na) {
            self.warn(
                "Comparing with na is never true. Use na(x) to find out whether a value is missing",
                span,
            );
        }
        let numbers = |t: &Ty| t.is_number() || matches!(t, Ty::Bool) && self.version < 6;
        if a.ty.join(&b.ty).is_none() && !(numbers(&a.ty) && numbers(&b.ty)) {
            return self.error(
                format!(
                    "{} cannot be compared with {}",
                    capital(&article(&a.ty)),
                    article(&b.ty)
                ),
                span,
            );
        }
        let ex = match (&a.ex, &b.ex) {
            (Ex::Const(x), Ex::Const(y)) => Ex::Const(Value::Bool(vm::same(x, y, not))),
            _ => Ex::Same(Box::new(a.ex), Box::new(b.ex), not),
        };
        Typed::new(ex, Ty::Bool)
    }

    /// The type of a choice between values.
    fn joined(&mut self, types: &[Ty], span: Span) -> Ty {
        match join_all(types) {
            Ok(ty) => ty,
            Err((a, b)) => {
                self.error(
                    format!(
                        "This gives {} in one case and {} in another",
                        article(&a),
                        article(&b)
                    ),
                    span,
                );
                Ty::Unknown
            }
        }
    }

    fn ternary(&mut self, when: &Expr, a: &Expr, b: &Expr, span: Span) -> Typed {
        let when = self.condition(when);
        let (a, b) = self.sometimes(&when, |c| (c.expr(a), c.expr(b)));
        let ty = self.joined(&[a.ty, b.ty], span);
        let ex = match when {
            Ex::Const(v) => {
                if v.truth() {
                    a.ex
                } else {
                    b.ex
                }
            }
            when => Ex::Choose(Box::new(when), Box::new(a.ex), Box::new(b.ex)),
        };
        Typed::new(ex, ty)
    }

    /// The type of a structure from those of its branches. `open` says that it can give nothing,
    /// which stands for `na`, or `false` for a truth value.
    fn outcome(&mut self, types: &[Ty], open: bool, value: Use, span: Span) -> (Ty, Option<Body>) {
        if value == Use::Ignored || types.iter().any(|t| matches!(t, Ty::Void)) {
            return (Ty::Void, None);
        }
        let ty = match join_all(types) {
            Err(_) if value == Use::Last => return (Ty::Void, None),
            _ => self.joined(types, span),
        };
        let rest = (open && matches!(ty, Ty::Bool)).then(|| Body {
            run: Vec::new(),
            value: Some(Ex::Const(Value::Bool(false))),
        });
        (ty, rest)
    }

    fn if_(
        &mut self,
        when: &Expr,
        then: &Block,
        other: Option<&Block>,
        value: Use,
        span: Span,
    ) -> Typed {
        let when = self.condition(when);
        let ((then, a), other) = self.sometimes(&when, |c| {
            (c.block(then, value), other.map(|b| c.block(b, value)))
        });
        let (other, types) = match other {
            Some((body, b)) => (Some(body), vec![a, b]),
            None => (None, vec![a]),
        };
        let (ty, rest) = self.outcome(&types, other.is_none(), value, span);
        Typed::new(
            Ex::If(Box::new(when), Box::new(then), other.or(rest).map(Box::new)),
            ty,
        )
    }

    fn switch(&mut self, on: Option<&Expr>, arms: &[Arm], value: Use, span: Span) -> Typed {
        let subject = on.map(|e| (self.expr(e), e.span));
        let mut cases: Vec<(Ex, Body)> = Vec::new();
        let (mut types, mut default) = (Vec::new(), None);
        self.conditional += usize::from(subject.as_ref().is_none_or(|(s, _)| !is_fixed(&s.ex)));
        for arm in arms {
            let when = arm.when.as_ref().map(|e| match &subject {
                None => self.condition(e),
                Some((subject, _)) => {
                    let when = self.expr(e);
                    if subject.ty.join(&when.ty).is_none() {
                        self.error(
                            format!(
                                "This is {}, but the switch is on {}",
                                article(&when.ty),
                                article(&subject.ty)
                            ),
                            e.span,
                        );
                    }
                    when.ex
                }
            });
            let (body, ty) = self.block(&arm.body, value);
            types.push(ty);
            match when {
                Some(when) => cases.push((when, body)),
                None => default = Some(body),
            }
        }
        self.conditional -= usize::from(subject.as_ref().is_none_or(|(s, _)| !is_fixed(&s.ex)));
        let (ty, rest) = self.outcome(&types, default.is_none(), value, span);
        let default = default.or(rest).map(Box::new);
        let ex = match subject {
            Some((subject, _)) => Ex::Switch(Box::new(subject.ex), cases, default),
            None => {
                let mut rest = default;
                for (when, body) in cases.into_iter().rev() {
                    let chain = Ex::If(Box::new(when), Box::new(body), rest.take());
                    rest = Some(Box::new(Body {
                        run: Vec::new(),
                        value: Some(chain),
                    }));
                }
                rest.map_or(Ex::Const(Value::Na), Ex::Block)
            }
        };
        Typed::new(ex, ty)
    }

    /// The body of a loop, with the names the loop gives it.
    fn repeated(
        &mut self,
        block: &Block,
        value: Use,
        names: &[(&(String, Span), usize, Ty)],
    ) -> (Body, Ty) {
        self.scopes.push(HashMap::new());
        for (name, slot, ty) in names {
            if name.0 != "_" {
                self.bind(name, What::Slot(*slot), ty.clone());
            }
        }
        self.loops += 1;
        self.conditional += 1;
        let answer = self.block(block, value);
        self.conditional -= 1;
        self.loops -= 1;
        self.scopes.pop();
        answer
    }

    fn count(
        &mut self,
        name: &(String, Span),
        from: &Expr,
        to: &Expr,
        by: Option<&Expr>,
        block: &Block,
        value: Use,
    ) -> Typed {
        let mut whole = true;
        let mut number = |c: &mut Self, e: &Expr| {
            let x = c.expr(e);
            whole &= matches!(x.ty, Ty::Int);
            c.fit(x, &Ty::Float, "The range of a loop", e.span)
        };
        let (from, to, by) = (
            number(self, from),
            number(self, to),
            by.map(|e| number(self, e)),
        );
        let slot = self.slot();
        let (body, ty) = self.repeated(
            block,
            value,
            &[(name, slot, if whole { Ty::Int } else { Ty::Float })],
        );
        Typed::new(
            Ex::For(Box::new(Count {
                slot,
                from,
                to,
                by,
                body,
            })),
            ty,
        )
    }

    fn each(
        &mut self,
        index: Option<&(String, Span)>,
        item: &(String, Span),
        of: &Expr,
        block: &Block,
        value: Use,
    ) -> Typed {
        let from = self.expr(of);
        let (key, element) = match &from.ty {
            Ty::Array(element) => (Ty::Int, (**element).clone()),
            Ty::Map(types) => (types.0.clone(), types.1.clone()),
            Ty::Unknown => (Ty::Unknown, Ty::Unknown),
            other => {
                let message = format!(
                    "A loop goes through an array or a map, but this is {}",
                    article(other)
                );
                self.error(message, of.span);
                (Ty::Unknown, Ty::Unknown)
            }
        };
        let item_slot = self.slot();
        let index_slot = index.map(|_| self.slot());
        let mut names = vec![(item, item_slot, element)];
        if let (Some(index), Some(slot)) = (index, index_slot) {
            names.push((index, slot, key));
        }
        let (body, ty) = self.repeated(block, value, &names);
        let each = Each {
            index: index_slot,
            item: item_slot,
            of: Ex::At(of.span, Box::new(from.ex)),
            body,
        };
        Typed::new(Ex::Each(Box::new(each)), ty)
    }

    // --- Functions of the script ----------------------------------------------------------------

    /// Whether a name is a variable here.
    pub(super) fn is_variable(&self, name: &str) -> bool {
        self.find(name).is_some()
    }

    /// Functions (or methods) of the script by name.
    pub(super) fn own_functions(&self, name: &str) -> Vec<Rc<Function>> {
        self.functions.get(name).cloned().unwrap_or_default()
    }

    /// Names of the script's functions.
    pub(super) fn function_names(&self) -> impl Iterator<Item = String> {
        self.functions.keys().cloned()
    }

    /// The fields of a type of the script with the expressions of their defaults.
    pub(super) fn class(&self, name: &str) -> Option<(Rc<Record>, Rc<TypeDecl>)> {
        self.classes
            .get(name)
            .map(|class| (class.record.clone(), class.declared.clone()))
    }

    /// The types of a function's parameters.
    pub(super) fn param_types(&mut self, function: &Function) -> Vec<Option<Ty>> {
        function
            .params
            .iter()
            .map(|p| p.ty.as_ref().map(|ty| self.type_ref(ty)))
            .collect()
    }

    /// An expression outside of any function, such as a default.
    pub(super) fn outside(&mut self, e: &Expr) -> Typed {
        let floor = std::mem::replace(&mut self.floor, self.scopes.len());
        let typed = self.expr(e);
        self.floor = floor;
        typed
    }

    /// Copies a function into a call. `args` holds a value for every parameter.
    pub(super) fn copy_in(
        &mut self,
        function: &Rc<Function>,
        args: Vec<Typed>,
        span: Span,
    ) -> Typed {
        let id = Rc::as_ptr(function);
        if self.inlining.contains(&id) {
            return self.error(
                format!(
                    "{} calls itself, which functions cannot do",
                    function.name.0
                ),
                span,
            );
        }
        self.called.insert(id);
        self.inlining.push(id);
        let mut names = HashSet::new();
        assigned_names(&function.body, &mut names);
        let floor = std::mem::replace(&mut self.floor, self.scopes.len());
        let (loops, declaring) = (std::mem::take(&mut self.loops), self.declaring.take());
        self.scopes.push(HashMap::new());
        let mut run = Vec::new();
        for (param, arg) in function.params.iter().zip(args) {
            let what = if is_fixed(&arg.ex) && !names.contains(&param.name.0) {
                What::Fixed(arg.ex)
            } else {
                let slot = self.slot();
                run.push(St::Set(slot, arg.ex));
                What::Slot(slot)
            };
            self.bind(&param.name, what, arg.ty);
        }
        self.assigned.push(names);
        let (body, ty) = self.block(&function.body, Use::Last);
        self.assigned.pop();
        self.scopes.pop();
        (self.loops, self.declaring) = (loops, declaring);
        self.floor = floor;
        self.inlining.pop();
        run.extend(body.run);
        let ex = match body.value {
            Some(value) if run.is_empty() => value,
            value => Ex::Block(Box::new(Body { run, value })),
        };
        Typed::new(ex, ty)
    }
}

/// Kinds of inputs as versions before 5 wrote them.
const OLD_INPUTS: [&str; 11] = [
    "bool",
    "integer",
    "float",
    "string",
    "symbol",
    "resolution",
    "session",
    "source",
    "color",
    "time",
    "price",
];

/// The type all of these fit, or two that do not go together.
fn join_all(types: &[Ty]) -> Result<Ty, (Ty, Ty)> {
    let mut all = types.iter();
    let first = all.next().cloned().unwrap_or(Ty::Void);
    all.try_fold(first, |ty, other| {
        ty.join(other).ok_or_else(|| (ty.clone(), other.clone()))
    })
}

/// Whether an expression has the same value on every bar.
pub fn is_fixed(ex: &Ex) -> bool {
    match ex {
        Ex::Const(_) | Ex::Input(_) => true,
        Ex::Neg(a) | Ex::Not(a) | Ex::Truth(a) | Ex::Whole(a) | Ex::Title(_, a) | Ex::At(_, a) => {
            is_fixed(a)
        }
        Ex::Math(_, a, b)
        | Ex::Quotient(a, b)
        | Ex::Concat(a, b)
        | Ex::Same(a, b, _)
        | Ex::And(a, b)
        | Ex::Or(a, b)
        | Ex::Both(a, b, _) => is_fixed(a) && is_fixed(b),
        Ex::Choose(a, b, c) => is_fixed(a) && is_fixed(b) && is_fixed(c),
        Ex::Pure(_, args) => args.iter().all(is_fixed),
        _ => false,
    }
}

/// `x` as a truth value.
pub fn truth(ex: Ex) -> Ex {
    match ex {
        Ex::Const(v) => Ex::Const(Value::Bool(v.truth())),
        ex => Ex::Truth(Box::new(ex)),
    }
}

/// A type as part of a sentence.
pub fn article(ty: &Ty) -> String {
    match ty {
        Ty::Int => "a whole number".into(),
        Ty::Float => "a number".into(),
        Ty::Bool => "true or false".into(),
        Ty::Str => "a text".into(),
        Ty::Color => "a color".into(),
        Ty::Na => "na".into(),
        Ty::Void => "nothing".into(),
        Ty::Tuple(items) => format!("{} values", items.len()),
        Ty::Array(_) | Ty::Enum(_) | Ty::Record(_)
            if ty
                .to_string()
                .starts_with(['a', 'e', 'i', 'o', 'u', 'A', 'E', 'I', 'O', 'U']) =>
        {
            format!("an {ty}")
        }
        _ => format!("a {ty}"),
    }
}

/// With a capital letter at the start.
pub fn capital(text: &str) -> String {
    let mut chars = text.chars();
    chars
        .next()
        .map_or(String::new(), |c| c.to_uppercase().chain(chars).collect())
}
