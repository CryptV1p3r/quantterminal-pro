//! Calls: which function is meant, which argument goes where, and the functions the compiler
//! handles itself.

use std::rc::Rc;

use serde_json::{Value as Json, json};

use super::Span;
use super::ast::{Arg, Expr, ExprKind, Function, TypeRef};
use super::compile::{Compiler, Typed, article, truth};
use super::library::{self, FUNCTIONS, InputKind, Run, Special};
use super::program::{Alert, Choice, Ex, Field, Input, Plot, PlotKind, Request};
use super::signature::{Default, Param, Shape, plain, signature};
use super::types::Ty;
use super::value::Value;
use super::{collections, vm};

/// An argument with the name it was given, if any.
struct Given {
    name: Option<(String, Span)>,
    value: Typed,
    span: Span,
}

/// Arguments in the order of the parameters.
struct Bound {
    /// `FUNCTIONS[index]`
    index: usize,
    /// One for every parameter; `None` when the call leaves it out.
    args: Vec<Option<(Typed, Span)>>,
    /// Any further ones.
    rest: Vec<(Typed, Span)>,
    /// What the open types are.
    open: [Option<Ty>; 2],
}

/// How strictly types are compared.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Fit {
    Strict,
    Loose,
}

/// Why a function does not take the arguments: how many fit before the problem, and what it is.
type Refused = (usize, String, Option<Span>);

impl Compiler {
    pub(super) fn call(
        &mut self,
        callee: &Expr,
        types: &[TypeRef],
        args: &[Arg],
        span: Span,
    ) -> Typed {
        let path = path_of(callee);
        let first = path
            .as_deref()
            .map(|p| p.split('.').next().unwrap_or(p).to_owned());
        let shadowed = first.as_ref().is_some_and(|name| self.is_variable(name));
        if let (Some(path), false) = (&path, shadowed) {
            return self.named_call(path, types, args, callee.span, span);
        }
        match &callee.kind {
            ExprKind::Member(of, name, name_span) => {
                let receiver = self.expr(of);
                if let Some(path) = path.filter(|p| {
                    !library::functions(p).is_empty() && self.method(&receiver.ty, name).is_none()
                }) {
                    return self.named_call(&path, types, args, callee.span, span);
                }
                self.method_call(receiver, of.span, name, *name_span, args, span)
            }
            _ => self.error("This is not a function", callee.span),
        }
    }

    fn given(&mut self, args: &[Arg]) -> Vec<Given> {
        args.iter()
            .map(|arg| Given {
                name: arg.name.clone(),
                value: self.expr(&arg.value),
                span: arg.value.span,
            })
            .collect()
    }

    /// Calls something by its full name.
    fn named_call(
        &mut self,
        path: &str,
        types: &[TypeRef],
        args: &[Arg],
        name_span: Span,
        span: Span,
    ) -> Typed {
        let own: Vec<_> = self
            .own_functions(path)
            .into_iter()
            .filter(|f| !f.method || library::functions(path).is_empty())
            .collect();
        if !own.is_empty() {
            let given = self.given(args);
            return self.own_call(&own, given, name_span, span);
        }
        if let Some((class, action)) = path.split_once('.')
            && let Some((record, declared)) = self.class(class)
        {
            let given = self.given(args);
            return match action {
                "new" => self.new_object(&Ty::Record(record), &declared.fields, given, span),
                "copy" if given.len() == 1 => {
                    let of = given
                        .into_iter()
                        .next()
                        .map_or_else(Typed::unknown, |g| g.value);
                    Typed::new(
                        Ex::At(span, Box::new(Ex::Host(collections::copy, vec![of.ex]))),
                        of.ty,
                    )
                }
                _ => self.error(format!("{class} has new and copy, not {action}"), name_span),
            };
        }
        let mut name = path.to_owned();
        if self.version <= 4 && library::functions(&name).is_empty() {
            let renamed = library::OLD_NAMES
                .iter()
                .find(|(old, _)| *old == name)
                .map(|(_, new)| (*new).to_owned());
            let prefixed = library::OLD_PREFIXES
                .iter()
                .map(|prefix| format!("{prefix}{name}"));
            if let Some(new) = renamed
                .into_iter()
                .chain(prefixed)
                .find(|new| !library::functions(new).is_empty())
            {
                name = new;
            }
        }
        if self.version <= 4 {
            match name.as_str() {
                "iff" | "offset" => return self.old_call(&name, args, span),
                "input" => return self.old_input(args, span),
                _ => {}
            }
        }
        if library::functions(&name).is_empty() {
            return self.unknown_function(path, args, name_span);
        }
        let declaring = self.declaring.take();
        let mut given = self.given(args);
        self.declaring = declaring;
        // Transparency was an argument of its own before version 6.
        let transparency = given
            .iter()
            .position(|g| g.name.as_ref().is_some_and(|(n, _)| n == "transp"))
            .filter(|_| self.version < 6)
            .map(|i| given.remove(i).value);
        let Some(bound) = self.bind_arguments(&name, given, name_span, span) else {
            return Typed::unknown();
        };
        self.library_call(bound, types, transparency, span)
    }

    fn unknown_function(&mut self, path: &str, args: &[Arg], span: Span) -> Typed {
        for arg in args {
            self.expr(&arg.value);
        }
        if let Some((_, reason)) = library::MISSING
            .iter()
            .find(|(start, _)| path.starts_with(start))
        {
            return self.error(*reason, span);
        }
        if library::variable(path).is_some() || library::constant(path).is_some() {
            return self.error(
                format!("{path} is a value, not a function: leave out the brackets"),
                span,
            );
        }
        let known = FUNCTIONS.iter().map(|f| f.name.to_owned());
        let last = path.rsplit('.').next().unwrap_or(path);
        let same = FUNCTIONS
            .iter()
            .find(|f| f.name.rsplit('.').next() == Some(last) && f.name != path)
            .map(|f| format!(". Did you mean {}?", f.name));
        let hint =
            same.unwrap_or_else(|| self.suggestion(path, known.chain(self.function_names())));
        self.error(format!("There is no function called {path}{hint}"), span)
    }

    // --- Methods --------------------------------------------------------------------------------

    /// The full name of a function of the library that works on `ty` as `x.name()`.
    fn method(&self, ty: &Ty, name: &str) -> Option<String> {
        let space = match ty {
            Ty::Array(_) => "array",
            Ty::Map(_) => "map",
            Ty::Line => "line",
            Ty::Label => "label",
            Ty::Box => "box",
            Ty::Table => "table",
            Ty::Linefill => "linefill",
            Ty::Polyline => "polyline",
            Ty::Point => "chart.point",
            _ => return None,
        };
        let full = format!("{space}.{name}");
        (!library::functions(&full).is_empty() && !name.starts_with("new") && name != "from")
            .then_some(full)
    }

    fn method_call(
        &mut self,
        receiver: Typed,
        of: Span,
        name: &str,
        name_span: Span,
        args: &[Arg],
        span: Span,
    ) -> Typed {
        let mut given = vec![Given {
            name: None,
            value: receiver.clone(),
            span: of,
        }];
        given.extend(self.given(args));
        let mut own = self.own_functions(name);
        own.retain(|f| f.method);
        if !own.is_empty() {
            let mut fitting = Vec::new();
            for function in own {
                let takes = self
                    .param_types(&function)
                    .first()
                    .cloned()
                    .flatten()
                    .is_none_or(|ty| ty.accepts(&receiver.ty));
                if takes {
                    fitting.push(function);
                }
            }
            if !fitting.is_empty() {
                return self.own_call(&fitting, given, name_span, span);
            }
        }
        if let Some(full) = self.method(&receiver.ty, name) {
            let Some(bound) = self.bind_arguments(&full, given, name_span, span) else {
                return Typed::unknown();
            };
            return self.library_call(bound, &[], None, span);
        }
        match &receiver.ty {
            Ty::Unknown => Typed::unknown(),
            Ty::Record(_) if name == "copy" => Typed::new(
                Ex::At(
                    span,
                    Box::new(Ex::Host(collections::copy, vec![receiver.ex])),
                ),
                receiver.ty,
            ),
            other => {
                let message = format!("There is no method {name}() on {}", article(other));
                self.error(message, name_span)
            }
        }
    }

    // --- Functions of the script ----------------------------------------------------------------

    fn own_call(
        &mut self,
        functions: &[Rc<Function>],
        given: Vec<Given>,
        name_span: Span,
        span: Span,
    ) -> Typed {
        let mut chosen = None;
        for function in functions {
            let types = self.param_types(function);
            if own_problem(function, &types, &given).is_none() {
                chosen = Some(function);
                break;
            }
        }
        let function = chosen.unwrap_or(&functions[functions.len() - 1]).clone();
        let types = self.param_types(&function);
        if chosen.is_none()
            && let Some((message, at)) = own_problem(&function, &types, &given)
        {
            // A number where a whole one is wanted, and the like, is settled below.
            let loose = given.len() <= function.params.len() && message.starts_with("Argument");
            if !loose {
                return self.error(message, at.unwrap_or(name_span));
            }
        }
        let mut values: Vec<Option<(Typed, Span)>> = function.params.iter().map(|_| None).collect();
        for (i, arg) in given.into_iter().enumerate() {
            let at = arg.name.as_ref().map_or(Some(i), |(name, _)| {
                function.params.iter().position(|p| p.name.0 == *name)
            });
            if let Some(place) = at.and_then(|at| values.get_mut(at)) {
                *place = Some((arg.value, arg.span));
            }
        }
        let mut args = Vec::with_capacity(values.len());
        for ((param, ty), value) in function.params.iter().zip(types).zip(values) {
            let (value, at) = match (value, &param.default) {
                (Some(value), _) => value,
                (None, Some(default)) => (self.outside(default), default.span),
                (None, None) => {
                    return self.error(
                        format!("{} needs a value for {}", function.name.0, param.name.0),
                        name_span,
                    );
                }
            };
            args.push(match ty {
                Some(ty) => Typed::new(self.fit(value, &ty, &param.name.0, at), ty),
                None => value,
            });
        }
        self.copy_in(&function, args, span)
    }

    /// `Type.new(…)`
    fn new_object(
        &mut self,
        ty: &Ty,
        fields: &[super::ast::Param],
        given: Vec<Given>,
        span: Span,
    ) -> Typed {
        let Ty::Record(record) = ty else {
            return Typed::unknown();
        };
        let types = record.fields.borrow().clone();
        let mut values: Vec<Option<Ex>> = types.iter().map(|_| None).collect();
        for (i, arg) in given.into_iter().enumerate() {
            let at = match &arg.name {
                None => Some(i).filter(|i| *i < types.len()),
                Some((name, _)) => types.iter().position(|(n, _)| n == name),
            };
            let Some(at) = at else {
                let message = match &arg.name {
                    Some((name, _)) => format!("{} has no field called {name}", record.name),
                    None => format!("{} has {} fields only", record.name, types.len()),
                };
                self.error(message, arg.name.map_or(arg.span, |(_, span)| span));
                continue;
            };
            values[at] = Some(self.fit(arg.value, &types[at].1, &types[at].0, arg.span));
        }
        let mut items = Vec::with_capacity(values.len());
        for ((value, (name, ty)), field) in values.into_iter().zip(&types).zip(fields) {
            items.push(match (value, &field.default) {
                (Some(value), _) => value,
                (None, Some(default)) => {
                    let first = self.outside(default);
                    self.fit(first, ty, name, default.span)
                }
                (None, None) => Ex::Const(nothing(ty)),
            });
        }
        Typed::new(Ex::At(span, Box::new(Ex::Record(items))), ty.clone())
    }

    // --- Functions of the library ---------------------------------------------------------------

    /// Finds the overload that takes the arguments and puts them in order.
    fn bind_arguments(
        &mut self,
        name: &str,
        given: Vec<Given>,
        name_span: Span,
        span: Span,
    ) -> Option<Bound> {
        let overloads = library::functions(name);
        let mut worst: Refused = (0, String::new(), None);
        for fit in [Fit::Strict, Fit::Loose] {
            for &index in overloads {
                match self.try_bind(index, &given, fit) {
                    Ok(open) => return Some(place(index, given, open)),
                    Err(refused) if refused.0 >= worst.0 || worst.1.is_empty() => worst = refused,
                    Err(_) => {}
                }
            }
        }
        self.error(
            worst.1,
            worst
                .2
                .unwrap_or(if given.is_empty() { span } else { name_span }),
        );
        None
    }

    fn try_bind(
        &self,
        index: usize,
        given: &[Given],
        fit: Fit,
    ) -> Result<[Option<Ty>; 2], Refused> {
        let (function, s) = (&FUNCTIONS[index], signature(index));
        let mut open = [None, None];
        let mut filled = vec![false; s.params.len()];
        for (i, arg) in given.iter().enumerate() {
            let param = match &arg.name {
                None if i < s.params.len() => Some(i),
                None if s.rest.is_some() => None,
                None => {
                    let most = s.params.len();
                    let message = if most == 0 {
                        format!("{}() takes no arguments", function.name)
                    } else {
                        format!(
                            "{}() takes at most {most} argument{}",
                            function.name,
                            if most == 1 { "" } else { "s" }
                        )
                    };
                    return Err((i, message, Some(arg.span)));
                }
                Some((name, span)) => match s.params.iter().position(|p| p.name == name) {
                    Some(at) => Some(at),
                    None => {
                        let hint =
                            self.suggestion(name, s.params.iter().map(|p| p.name.to_owned()));
                        return Err((
                            i,
                            format!("{}() has no argument called {name}{hint}", function.name),
                            Some(*span),
                        ));
                    }
                },
            };
            let (shape, label) = match param {
                Some(at) if filled[at] => {
                    return Err((
                        i,
                        format!("{} is given twice", s.params[at].name),
                        Some(arg.span),
                    ));
                }
                Some(at) => {
                    filled[at] = true;
                    (&s.params[at].shape, s.params[at].name)
                }
                None => (s.rest.as_ref().unwrap_or(&Shape::Any), "value"),
            };
            let widen = function.name == "array.from";
            if !takes(shape, &arg.value.ty, &mut open, fit, self.version, widen) {
                let wanted = match shape {
                    Shape::Number => "a number".to_owned(),
                    Shape::Open(_) | Shape::Any => article(&shape.ty(&open)),
                    _ => article(&shape.ty(&open)),
                };
                return Err((
                    i + 1,
                    format!(
                        "{label} of {}() should be {wanted}, but this is {}",
                        function.name,
                        article(&arg.value.ty)
                    ),
                    Some(arg.span),
                ));
            }
        }
        for (param, filled) in s.params.iter().zip(filled) {
            if !filled && param.default == Default::Required {
                return Err((
                    given.len(),
                    format!("{}() needs a value for {}", function.name, param.name),
                    None,
                ));
            }
        }
        Ok(open)
    }

    /// The expression of an argument, or of its default.
    fn argument(
        &mut self,
        param: &Param,
        given: Option<(Typed, Span)>,
        open: &[Option<Ty>; 2],
        function: &str,
    ) -> Ex {
        let Some((value, span)) = given else {
            return Ex::Const(match (param.default.value(), &param.shape) {
                (Value::Na, shape) => nothing(&shape.ty(open)),
                (value, _) => value,
            });
        };
        match (&param.shape, &value.ty) {
            (Shape::Any, Ty::Enum(members))
                if function.starts_with("str.") || function.starts_with("log.") =>
            {
                Ex::Title(members.clone(), Box::new(value.ex))
            }
            (Shape::Any | Shape::Number, _) => value.ex,
            (shape, _) => {
                let ty = shape.ty(open);
                self.fit(value, &ty, param.name, span)
            }
        }
    }

    fn library_call(
        &mut self,
        bound: Bound,
        types: &[TypeRef],
        transparency: Option<Typed>,
        span: Span,
    ) -> Typed {
        let (function, s) = (&FUNCTIONS[bound.index], signature(bound.index));
        if let Run::Special(special) = function.run {
            return self.special(special, bound, types, transparency, span);
        }
        let numbers: Vec<&Ty> = s
            .params
            .iter()
            .zip(&bound.args)
            .filter(|(p, _)| p.shape == Shape::Number)
            .filter_map(|(_, a)| a.as_ref().map(|(t, _)| &t.ty))
            .chain(bound.rest.iter().map(|(t, _)| &t.ty))
            .collect();
        let ty = match &s.returns {
            Shape::Number
                if !numbers.is_empty() && numbers.iter().all(|t| matches!(t, Ty::Int)) =>
            {
                Ty::Int
            }
            shape => shape.ty(&bound.open),
        };
        let mut args: Vec<Ex> = Vec::with_capacity(bound.args.len() + bound.rest.len());
        for (param, given) in s.params.iter().zip(bound.args) {
            args.push(self.argument(param, given, &bound.open, function.name));
        }
        let rest = Param {
            name: "value",
            shape: s.rest.clone().unwrap_or(Shape::Any),
            default: Default::Na,
        };
        for given in bound.rest {
            args.push(self.argument(&rest, Some(given), &bound.open, function.name));
        }
        let ex = match function.run {
            Run::Pure(run) => match constants(&args) {
                Some(values) => match run(&values) {
                    Ok(value) => Ex::Const(value),
                    Err(message) => return self.error(message, span),
                },
                None => Ex::Pure(run, args),
            },
            Run::Site(run) => {
                if self.conditional > 0 && function.name != "math.random" {
                    self.warn(
                        format!("{} is worked out only on some bars here, so its value can be off. Give it a name before the condition and use that", function.name),
                        span,
                    );
                }
                Ex::Site(run, self.site(), args)
            }
            Run::Host(run) => Ex::Host(run, args),
            Run::Make(kind) => Ex::Make(kind, args),
            Run::Set(kind, fields) => Ex::Set(kind, fields, args),
            Run::Get(kind, field) => Ex::Get(kind, field, Box::new(args.swap_remove(0))),
            Run::Special(_) => unreachable!("handled above"),
        };
        let ex = if matches!(ex, Ex::Const(_)) {
            ex
        } else {
            Ex::At(span, Box::new(ex))
        };
        Typed::new(ex, ty)
    }

    /// `iff(when, a, b)` and `offset(x, n)` of version 4.
    fn old_call(&mut self, name: &str, args: &[Arg], span: Span) -> Typed {
        match (name, args) {
            ("iff", [when, a, b]) => {
                let when = self.condition(&when.value);
                let (a, b) = (self.expr(&a.value), self.expr(&b.value));
                let Some(ty) = a.ty.join(&b.ty) else {
                    return self.error(
                        format!(
                            "This gives {} in one case and {} in another",
                            article(&a.ty),
                            article(&b.ty)
                        ),
                        span,
                    );
                };
                Typed::new(
                    Ex::Choose(Box::new(when), Box::new(a.ex), Box::new(b.ex)),
                    ty,
                )
            }
            ("offset", [x, n]) => {
                let (x, n) = (self.expr(&x.value), self.expr(&n.value));
                Typed::new(self.back(x.ex, &x.ty, n.ex, span), x.ty)
            }
            _ => self.error(
                format!(
                    "{name}() takes {} arguments",
                    if name == "iff" { 3 } else { 2 }
                ),
                span,
            ),
        }
    }

    /// `input(20, title = "Length", type = input.integer)` of version 4.
    fn old_input(&mut self, args: &[Arg], span: Span) -> Typed {
        const ORDER: [&str; 8] = [
            "defval", "title", "type", "minval", "maxval", "confirm", "step", "options",
        ];
        let declaring = self.declaring.take();
        let mut given = self.given(args);
        self.declaring = declaring;
        for (i, arg) in given.iter_mut().enumerate() {
            if arg.name.is_none() {
                arg.name = Some((ORDER.get(i).unwrap_or(&"options").to_string(), arg.span));
            }
        }
        let named = |name: &str| {
            given
                .iter()
                .position(|g| g.name.as_ref().is_some_and(|(n, _)| n == name))
        };
        let kind = named("type").map(|i| given.remove(i).value.ex);
        let choices = named_in(&given, "options").is_some();
        let kind = match kind {
            Some(Ex::Const(Value::Str(kind))) => match &*kind {
                "integer" => "input.int",
                "resolution" => "input.timeframe",
                "float" => "input.float",
                "bool" => "input.bool",
                "string" => "input.string",
                "symbol" => "input.symbol",
                "session" => "input.session",
                "source" => "input.source",
                "color" => "input.color",
                "time" => "input.time",
                _ => "input.price",
            },
            _ => match given.first().map(|g| &g.value.ty) {
                Some(Ty::Int)
                    if named_in(&given, "minval")
                        .or(named_in(&given, "maxval"))
                        .is_some()
                        || choices =>
                {
                    "input.int"
                }
                Some(Ty::Float)
                    if named_in(&given, "minval")
                        .or(named_in(&given, "step"))
                        .is_some()
                        || choices =>
                {
                    "input.float"
                }
                Some(Ty::Str) if choices => "input.string",
                _ => "input",
            },
        };
        match self.bind_arguments(kind, given, span, span) {
            Some(bound) => self.library_call(bound, &[], None, span),
            None => Typed::unknown(),
        }
    }

    // --- Functions the compiler handles ---------------------------------------------------------

    fn special(
        &mut self,
        special: Special,
        mut bound: Bound,
        types: &[TypeRef],
        transparency: Option<Typed>,
        span: Span,
    ) -> Typed {
        match special {
            Special::Indicator => self.indicator(&bound, span),
            Special::Refused => {
                self.named = true;
                let name = FUNCTIONS[bound.index].name;
                let more = if name == "strategy" {
                    "Change strategy(…) to indicator(…) and take out the strategy.* orders to draw it. Orders are tested in the Strategy Tester"
                } else {
                    "Only indicators run here"
                };
                self.error(format!("This is a {name}. {more}"), span)
            }
            Special::Input(kind) => self.input(kind, &mut bound, span),
            Special::Plot => self.plot(PlotKind::Line, bound, transparency, span),
            Special::Shape => self.plot(PlotKind::Shape, bound, transparency, span),
            Special::Char => self.plot(PlotKind::Char, bound, transparency, span),
            Special::Arrow => self.plot(PlotKind::Arrow, bound, transparency, span),
            Special::Candle if FUNCTIONS[bound.index].name == "plotbar" => {
                self.plot(PlotKind::Bar, bound, transparency, span)
            }
            Special::Candle => self.plot(PlotKind::Candle, bound, transparency, span),
            Special::Hline => self.plot(PlotKind::Hline, bound, transparency, span),
            Special::Fill => self.plot(PlotKind::Fill, bound, transparency, span),
            Special::Background => self.plot(PlotKind::Background, bound, transparency, span),
            Special::BarColor => self.plot(PlotKind::BarColor, bound, transparency, span),
            Special::Alert => self.alert_condition(&mut bound, span),
            Special::Security => self.security(bound, span),
            Special::NewArray => {
                let first = bound.args[1].take();
                let ty = match (types, &first) {
                    ([ty], _) => self.type_ref(ty),
                    (_, Some((value, _))) => value.ty.clone(),
                    _ => return self.error("Write what the array holds: array.new<float>()", span),
                };
                let size = bound.args[0]
                    .take()
                    .map_or(Ex::Const(Value::Num(0.0)), |(size, at)| {
                        self.fit(size, &Ty::Int, "size", at)
                    });
                let first = match first {
                    Some((value, at)) => self.fit(value, &ty, "initial_value", at),
                    None => Ex::Const(nothing(&ty)),
                };
                Typed::new(
                    Ex::At(
                        span,
                        Box::new(Ex::Host(collections::filled, vec![size, first])),
                    ),
                    Ty::Array(Rc::new(ty)),
                )
            }
            Special::NewMap => match types {
                [key, value] => {
                    let types = (self.type_ref(key), self.type_ref(value));
                    Typed::new(
                        Ex::Host(collections::new_map, Vec::new()),
                        Ty::Map(Rc::new(types)),
                    )
                }
                _ => self.error("Write what the map holds: map.new<string, float>()", span),
            },
            Special::Nz => {
                let Some((x, _)) = bound.args[0].take() else {
                    return Typed::unknown();
                };
                let (other, ty) = match bound.args[1].take() {
                    Some((y, at)) => match x.ty.join(&y.ty) {
                        Some(ty) => (y.ex, ty),
                        None => {
                            return self.error(
                                format!(
                                    "The replacement should be {}, but this is {}",
                                    article(&x.ty),
                                    article(&y.ty)
                                ),
                                at,
                            );
                        }
                    },
                    None => match &x.ty {
                        Ty::Bool => (Ex::Const(Value::Bool(false)), Ty::Bool),
                        Ty::Color => (Ex::Const(Value::Color(0)), Ty::Color),
                        Ty::Str => (Ex::Const(Value::text("")), Ty::Str),
                        ty => (Ex::Const(Value::Num(0.0)), ty.clone()),
                    },
                };
                Typed::new(Ex::Nz(Box::new(x.ex), Box::new(other)), ty)
            }
            Special::Cast(to) => {
                let Some((x, at)) = bound.args[0].take() else {
                    return Typed::unknown();
                };
                let wanted = plain(to).unwrap_or(Ty::Unknown);
                let number = matches!(x.ty, Ty::Int | Ty::Float | Ty::Bool | Ty::Na | Ty::Unknown);
                let ex = match wanted {
                    Ty::Int if number => whole(x.ex),
                    Ty::Float if number => match x.ex {
                        Ex::Const(v) => Ex::Const(Value::Num(v.num())),
                        ex => ex,
                    },
                    Ty::Bool if number => truth(x.ex),
                    _ => self.fit(x, &wanted, "The value", at),
                };
                Typed::new(ex, wanted)
            }
        }
    }

    /// Works out an argument that has to be known before the script runs.
    fn fixed(&mut self, given: &Option<(Typed, Span)>, what: &str) -> Option<Value> {
        let (value, span) = given.as_ref()?;
        if matches!(value.ty, Ty::Unknown) {
            return None;
        }
        let answer = match &value.ex {
            Ex::Const(value) => Some(value.clone()),
            ex => vm::constant(ex),
        };
        if answer.is_none() {
            self.error(
                format!("{what} has to be known before the script runs: write the value itself"),
                *span,
            );
        }
        answer
    }

    fn indicator(&mut self, bound: &Bound, span: Span) -> Typed {
        let done = Typed::new(Ex::Const(Value::Na), Ty::Void);
        if self.named || self.local > 0 {
            self.error("indicator(…) stands once, at the start of the script", span);
            return done;
        }
        self.named = true;
        let s = signature(bound.index);
        for (param, given) in s.params.iter().zip(&bound.args) {
            let Some(value) = self.fixed(given, param.name) else {
                continue;
            };
            let count = |most: f64| {
                // Between 0 and 500.
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let count = value.num().clamp(0.0, most) as usize;
                count
            };
            let program = &mut self.program;
            match param.name {
                "title" => program.title = value.str().to_string(),
                "shorttitle" => program.short_title = value.str().to_string(),
                "overlay" => program.overlay = value.truth(),
                "behind_chart" => program.in_front = !value.truth(),
                "format" => {
                    program.format = Some(value.str().to_string()).filter(|f| !f.is_empty())
                }
                "precision" if !value.is_na() => {
                    program.precision = u32::try_from(count(16.0)).ok()
                }
                "max_lines_count" => program.limits.lines = count(500.0),
                "max_labels_count" => program.limits.labels = count(500.0),
                "max_boxes_count" => program.limits.boxes = count(500.0),
                "max_polylines_count" => program.limits.polylines = count(100.0),
                "timeframe" if !value.str().is_empty() => {
                    let at = given.as_ref().map_or(span, |(_, at)| *at);
                    self.warn("The script runs on the chart's timeframe. For another one, use request.security()", at);
                }
                _ => {}
            }
        }
        if self.program.short_title.is_empty() {
            self.program.short_title = self.program.title.clone();
        }
        done
    }

    fn alert_condition(&mut self, bound: &mut Bound, span: Span) -> Typed {
        if self.local > 0 {
            return self.error(
                "alertcondition() stands outside of blocks and functions",
                span,
            );
        }
        let title = self
            .fixed(&bound.args[1], "title")
            .map_or("Alert".into(), |v| v.str());
        let message = self
            .fixed(&bound.args[2], "message")
            .map_or("".into(), |v| v.str());
        let when = match bound.args[0].take() {
            Some((when, at)) => self.fit(when, &Ty::Bool, "condition", at),
            None => return Typed::unknown(),
        };
        self.program.alerts.push(Alert {
            title: title.to_string(),
            message: message.to_string(),
        });
        Typed::new(
            Ex::Alert(self.program.alerts.len() - 1, Box::new(when)),
            Ty::Void,
        )
    }

    fn plot(
        &mut self,
        kind: PlotKind,
        bound: Bound,
        transparency: Option<Typed>,
        span: Span,
    ) -> Typed {
        const BLUE: u32 = 0x2962_FFFF;
        let (function, s) = (&FUNCTIONS[bound.index], signature(bound.index));
        if self.local > 0 {
            return self.error(format!("{}() stands outside of blocks and functions. Give it na on the bars where it should not draw", function.name), span);
        }
        let (mut numbers, mut colors, mut settings, mut title) =
            (Vec::new(), Vec::new(), Vec::new(), String::new());
        for (param, given) in s.params.iter().zip(bound.args) {
            let explicit = given.is_some();
            let price = matches!(
                param.name,
                "series" | "open" | "high" | "low" | "close" | "top_value" | "bottom_value"
            );
            let color = param.shape == Shape::Plain("color") && !(kind == PlotKind::Hline);
            if let ("plot1" | "plot2" | "hline1" | "hline2", Some((value, at))) =
                (param.name, &given)
                && !matches!(value.ty, Ty::Plot | Ty::Hline | Ty::Unknown)
            {
                return self.error(format!("fill() goes between two plots or two lines, but this is {}. Write p = plot(…) and use p", article(&value.ty)), *at);
            }
            let mut ex = self.argument(param, given, &bound.open, function.name);
            if !explicit && (color || param.name == "color") {
                ex = match (kind, param.name) {
                    (PlotKind::Fill, "color") => Ex::Const(Value::Color(BLUE & 0xffff_ff00 | 0x1a)),
                    (_, "textcolor" | "wickcolor" | "bordercolor") => Ex::Const(Value::Na),
                    (PlotKind::Arrow, "colorup") => Ex::Const(Value::Color(0x0899_81FF)),
                    (PlotKind::Arrow, "colordown") => Ex::Const(Value::Color(0xF236_45FF)),
                    _ => Ex::Const(Value::Color(BLUE)),
                };
            }
            if let (Some(t), "color") = (&transparency, param.name) {
                ex = Ex::Pure(library::see_through, vec![ex, t.ex.clone()]);
            } else if self.version <= 4
                && param.name == "color"
                && matches!(kind, PlotKind::Fill | PlotKind::Background)
            {
                ex = Ex::Pure(library::see_through, vec![ex, Ex::Const(Value::Num(90.0))]);
            }
            if price {
                numbers.push(ex);
            } else if color {
                colors.push(ex);
            } else {
                if let ("title", Ex::Const(text)) = (param.name, &ex) {
                    title = text.str().to_string();
                }
                if explicit || !matches!(ex, Ex::Const(Value::Na)) {
                    settings.push((param.name, ex));
                }
            }
        }
        if let PlotKind::Shape | PlotKind::Char = kind
            && title.is_empty()
            && let Some((_, Ex::Const(text))) = settings.iter().find(|(name, _)| *name == "text")
        {
            title = text.str().to_string();
        }
        let plots = &mut self.program.plots;
        plots.push(Plot {
            kind,
            title,
            numbers: numbers.len(),
            colors: colors.len(),
            settings,
        });
        if plots.len() == 257 {
            self.error("A script can have 256 plots", span);
        }
        let number = self.program.plots.len() - 1;
        numbers.append(&mut colors);
        let ty = match kind {
            PlotKind::Line => Ty::Plot,
            PlotKind::Hline => Ty::Hline,
            _ => Ty::Void,
        };
        Typed::new(Ex::At(span, Box::new(Ex::Plot(number, numbers))), ty)
    }

    fn security(&mut self, bound: Bound, span: Span) -> Typed {
        let s = signature(bound.index);
        let mut args = bound.args.into_iter();
        let mut next = |c: &mut Self| {
            let given = args.next().flatten();
            let param = &s.params[s.params.len() - args.len() - 1];
            let ty = given.as_ref().map_or(Ty::Unknown, |(t, _)| t.ty.clone());
            (
                c.argument(param, given, &bound.open, "request.security"),
                ty,
            )
        };
        let (symbol, _) = next(self);
        let (timeframe, _) = next(self);
        let (value, ty) = next(self);
        let ((gaps, _), (lookahead, _), (lenient, _)) = (next(self), next(self), next(self));
        let plain = |ty: &Ty| !ty.is_reference();
        let ok = match &ty {
            Ty::Tuple(items) => items.iter().all(plain),
            ty => plain(ty),
        };
        if !ok {
            return self.error("Another timeframe can give numbers, texts, colors and true or false, but not arrays, objects or drawings", span);
        }
        let number = self.program.requests;
        self.program.requests += 1;
        let request = Request {
            number,
            symbol,
            timeframe,
            value,
            gaps,
            lookahead,
            lenient,
            width: if let Ty::Tuple(items) = &ty {
                Some(items.len())
            } else {
                None
            },
        };
        Typed::new(Ex::At(span, Box::new(Ex::Security(Box::new(request)))), ty)
    }

    fn input(&mut self, kind: InputKind, bound: &mut Bound, span: Span) -> Typed {
        let s = signature(bound.index);
        let mut take = |name: &str| {
            s.params
                .iter()
                .position(|p| p.name == name)
                .and_then(|i| bound.args[i].take())
        };
        let default = take("defval");
        let (title, group, inline, tooltip) = (
            take("title"),
            take("group"),
            take("inline"),
            take("tooltip"),
        );
        let (min, max, step, options, active) = (
            take("minval"),
            take("maxval"),
            take("step"),
            take("options"),
            take("active"),
        );
        let Some((default, at)) = default else {
            return Typed::unknown();
        };
        // `input(close)` asks for a price of the bar.
        let source = match &default.ex {
            Ex::Bar(field) => Field::SOURCES
                .iter()
                .find(|(_, f)| f == field)
                .map(|(name, _)| *name),
            _ => None,
        };
        let kind = match (kind, &default.ty) {
            (InputKind::Any, _) if source.is_some() => InputKind::Source,
            (InputKind::Any, Ty::Bool) => InputKind::Bool,
            (InputKind::Any, Ty::Int) => InputKind::Int,
            (InputKind::Any, Ty::Float) => InputKind::Float,
            (InputKind::Any, Ty::Str) => InputKind::String,
            (InputKind::Any, Ty::Color) => InputKind::Color,
            (InputKind::Any, Ty::Enum(_)) => InputKind::Enum,
            (kind, _) => kind,
        };
        let (wanted, members) = match (kind, &default.ty) {
            (InputKind::Int | InputKind::Time, _) => (Ty::Int, None),
            (InputKind::Float | InputKind::Price | InputKind::Source, _) => (Ty::Float, None),
            (InputKind::Bool, _) => (Ty::Bool, None),
            (InputKind::Color, _) => (Ty::Color, None),
            (InputKind::Enum, Ty::Enum(members)) => (default.ty.clone(), Some(members.clone())),
            (InputKind::Enum, Ty::Unknown) => return Typed::unknown(),
            (InputKind::Enum, other) => {
                let message = format!(
                    "input.enum() starts with a member of an enum, but this is {}",
                    article(other)
                );
                return self.error(message, at);
            }
            (InputKind::Any, other) => {
                let message = format!("An input cannot start with {}", article(other));
                return self.error(message, at);
            }
            _ => (Ty::Str, None),
        };
        let default = if kind == InputKind::Source {
            match source {
                Some(name) => Value::text(name),
                None => return self.error("The price of an input is open, high, low, close, hl2, hlc3, ohlc4, hlcc4 or volume", at),
            }
        } else {
            let ex = self.fit(default, &wanted, "The default", at);
            match self.fixed(&Some((Typed::new(ex, wanted.clone()), at)), "The default") {
                Some(value) => value,
                None => return Typed::new(Ex::Const(nothing(&wanted)), wanted),
            }
        };
        let names: Vec<String> = members
            .iter()
            .flat_map(|m| m.members.iter().map(|(name, _)| name.clone()))
            .collect();
        let to_json = |value: &Value| json_of(value, &names);
        let mut choices = Vec::new();
        if let Some((list, at)) = options {
            let items = match list.ex {
                Ex::Tuple(items) => items,
                _ => {
                    self.error(
                        "Write the options as a list: options = [\"EMA\", \"SMA\"]",
                        at,
                    );
                    Vec::new()
                }
            };
            for item in items {
                let value = self.fixed(&Some((Typed::new(item, wanted.clone()), at)), "An option");
                if let Some(value) = value {
                    choices.push(choice(&value, members.as_deref(), to_json(&value)));
                }
            }
            if !choices.is_empty() && !choices.iter().any(|c| c.value == to_json(&default)) {
                self.error("The default is not one of the options", at);
            }
        } else if let Some(members) = &members {
            choices = (0..names.len())
                .map(|i| Value::Num(i as f64))
                .map(|v| choice(&v, Some(members), to_json(&v)))
                .collect();
        }
        let text = |c: &mut Self, given: &Option<(Typed, Span)>, what: &str| {
            c.fixed(given, what)
                .map_or(String::new(), |v| v.str().to_string())
        };
        let title = text(self, &title, "title");
        let (group, inline, tooltip) = (
            text(self, &group, "group"),
            text(self, &inline, "inline"),
            text(self, &tooltip, "tooltip"),
        );
        let limit = |c: &mut Self, given: &Option<(Typed, Span)>, what: &str| {
            c.fixed(given, what)
                .map(|v| v.num())
                .filter(|x| x.is_finite())
        };
        let (min, max, step) = (
            limit(self, &min, "minval"),
            limit(self, &max, "maxval"),
            limit(self, &step, "step"),
        );
        let index = self.program.inputs.len();
        let mut id = self
            .declaring
            .clone()
            .filter(|name| name.is_ascii())
            .unwrap_or_else(|| format!("in_{index}"));
        if self.program.inputs.iter().any(|input| input.id == id) {
            id = format!("{id}_{index}");
        }
        if let Some((active, at)) = active {
            let ex = self.fit(active, &Ty::Bool, "active", at);
            self.program.active.insert(index, ex);
        }
        let input = Input {
            title: if title.is_empty() { id.clone() } else { title },
            id,
            kind,
            default: to_json(&default),
            min,
            max,
            step,
            options: choices,
            group,
            inline,
            tooltip,
            members: names,
        };
        if self.program.inputs.len() == 1000 {
            return self.error("A script can have 1,000 inputs", span);
        }
        self.program.inputs.push(input);
        Typed::new(Ex::Input(index), wanted)
    }
}

/// Whether two values of the call name a parameter.
fn named_in(given: &[Given], name: &str) -> Option<usize> {
    given
        .iter()
        .position(|g| g.name.as_ref().is_some_and(|(n, _)| n == name))
}

/// `a.b.c` as text.
fn path_of(e: &Expr) -> Option<String> {
    match &e.kind {
        ExprKind::Name(name) => Some(name.clone()),
        ExprKind::Member(of, name, _) => path_of(of).map(|of| format!("{of}.{name}")),
        _ => None,
    }
}

/// Why a function of the script does not take the arguments.
fn own_problem(
    function: &Function,
    types: &[Option<Ty>],
    given: &[Given],
) -> Option<(String, Option<Span>)> {
    let name = &function.name.0;
    let mut filled = vec![false; types.len()];
    for (i, arg) in given.iter().enumerate() {
        let at = match &arg.name {
            None if i < types.len() => i,
            None => {
                let most = types.len();
                return Some((
                    format!(
                        "{name}() takes {most} argument{}, but there are {}",
                        if most == 1 { "" } else { "s" },
                        given.len()
                    ),
                    Some(arg.span),
                ));
            }
            Some((wanted, span)) => {
                match function.params.iter().position(|p| p.name.0 == *wanted) {
                    Some(at) => at,
                    None => {
                        return Some((
                            format!("{name}() has no argument called {wanted}"),
                            Some(*span),
                        ));
                    }
                }
            }
        };
        if filled[at] {
            return Some((
                format!("{} is given twice", function.params[at].name.0),
                Some(arg.span),
            ));
        }
        filled[at] = true;
        if types[at]
            .as_ref()
            .is_some_and(|ty| !ty.accepts(&arg.value.ty))
        {
            return Some((
                format!("Argument {}", function.params[at].name.0),
                Some(arg.span),
            ));
        }
    }
    let missing = function
        .params
        .iter()
        .zip(filled)
        .find(|(p, filled)| !filled && p.default.is_none());
    missing.map(|(p, _)| (format!("{name}() needs a value for {}", p.name.0), None))
}

/// Whether a parameter takes a type. Fills in what the open types are.
fn takes(
    shape: &Shape,
    ty: &Ty,
    open: &mut [Option<Ty>; 2],
    fit: Fit,
    version: u32,
    widen: bool,
) -> bool {
    match (shape, ty) {
        (_, Ty::Unknown) => true,
        (Shape::Any, _) => !matches!(ty, Ty::Void),
        (Shape::Void, _) => false,
        (Shape::Number, _) => ty.is_number() || matches!(ty, Ty::Na),
        (Shape::Open(i), _) => match &open[*i] {
            None => {
                open[*i] = Some(ty.clone());
                true
            }
            Some(known) if known.accepts(ty) => true,
            Some(known) if widen && ty.accepts(known) => {
                open[*i] = Some(ty.clone());
                true
            }
            Some(known) => fit == Fit::Loose && known.is_number() && ty.is_number(),
        },
        (Shape::Array(_) | Shape::Map(..), Ty::Na) => true,
        (Shape::Array(of), Ty::Array(element)) => match &**of {
            Shape::Open(i) if open[*i].is_none() => {
                open[*i] = Some((**element).clone());
                true
            }
            _ => takes(of, element, open, fit, version, widen),
        },
        (Shape::Map(key, value), Ty::Map(types)) => {
            takes(key, &types.0, open, fit, version, widen)
                && takes(value, &types.1, open, fit, version, widen)
        }
        (Shape::Plain(name), _) => plain(name).is_some_and(|wanted| {
            wanted.accepts(ty)
                || fit == Fit::Loose
                    && match wanted {
                        Ty::Int => ty.is_number(),
                        Ty::Bool => version < 6 && (ty.is_number() || matches!(ty, Ty::Na)),
                        _ => false,
                    }
        }),
        _ => false,
    }
}

/// Puts arguments that fit in the order of the parameters.
fn place(index: usize, given: Vec<Given>, open: [Option<Ty>; 2]) -> Bound {
    let s = signature(index);
    let mut bound = Bound {
        index,
        args: s.params.iter().map(|_| None).collect(),
        rest: Vec::new(),
        open,
    };
    for (i, arg) in given.into_iter().enumerate() {
        let at = match &arg.name {
            None => Some(i).filter(|i| *i < s.params.len()),
            Some((name, _)) => s.params.iter().position(|p| p.name == name),
        };
        match at {
            Some(at) => bound.args[at] = Some((arg.value, arg.span)),
            None => bound.rest.push((arg.value, arg.span)),
        }
    }
    bound
}

/// The values of arguments that are all fixed.
fn constants(args: &[Ex]) -> Option<Vec<Value>> {
    args.iter()
        .map(|ex| {
            if let Ex::Const(value) = ex {
                Some(value.clone())
            } else {
                None
            }
        })
        .collect()
}

/// What a value of this type is before it has one.
pub fn nothing(ty: &Ty) -> Value {
    match ty {
        Ty::Bool => Value::Bool(false),
        ty if ty.is_numeric_value() => Value::Num(f64::NAN),
        _ => Value::Na,
    }
}

fn whole(ex: Ex) -> Ex {
    match ex {
        Ex::Const(v) => Ex::Const(Value::Num(libm::trunc(v.num()))),
        ex => Ex::Whole(Box::new(ex)),
    }
}

/// A setting's value as the settings window keeps it. Members of an enumeration go by name.
fn json_of(value: &Value, members: &[String]) -> Json {
    // Positions are small whole numbers.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    match value {
        Value::Num(x) if !members.is_empty() => members
            .get(*x as usize)
            .map_or(Json::Null, |name| json!(name)),
        Value::Num(x) if *x == libm::trunc(*x) && x.abs() < 9e15 => json!(*x as i64),
        Value::Num(x) => json!(x),
        Value::Bool(b) => json!(b),
        Value::Str(text) => json!(&**text),
        Value::Color(rgba) => json!(vm::hex(*rgba)),
        _ => Json::Null,
    }
}

fn choice(value: &Value, members: Option<&super::types::Enumeration>, json: Json) -> Choice {
    // As above.
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let label = match members {
        Some(members) => members
            .members
            .get(value.num() as usize)
            .map_or(String::new(), |(_, title)| title.clone()),
        None => super::strings::plain(value),
    };
    Choice { value: json, label }
}
