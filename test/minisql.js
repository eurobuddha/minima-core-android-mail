/*
 * minisql.js: an in-memory stand-in for the node's per-MiniDapp H2 database, for the statement shapes lib/mailstore.js
 * uses and nothing more. ES5, so the SAME file backs MDS.sql in the Node vm harness and in the Rhino gate.
 *
 * Result shape copies org/minima/utils/SqlDB.executeGenericSQL: a SELECT gives { status:true, results:true, count,
 * rows } with UPPER-CASE column names and every value as a STRING (obj.toString()), a NULL column omitted; anything
 * else gives { status:true, results:false }; a failure gives { status:false, error }. A duplicate primary key fails,
 * as H2 does. Grammar: CREATE TABLE IF NOT EXISTS, INSERT INTO … VALUES, MERGE INTO … KEY(…) VALUES, UPDATE … SET …
 * [WHERE], DELETE FROM … [WHERE], SELECT cols|* FROM … [WHERE]; WHERE is col op literal joined by AND / OR with ( ).
 */
(function (g) {
  'use strict';
  function create() {
    var tables = {};
    var log = [];

    function lex(s) {
      var out = [], i = 0, m;
      while (i < s.length) {
        var c = s.charAt(i);
        if (/\s/.test(c)) { i++; continue; }
        if (c === "'") {
          var v = '', j = i + 1;
          for (;;) {
            if (j >= s.length) throw new Error('unterminated string');
            if (s.charAt(j) === "'") { if (s.charAt(j + 1) === "'") { v += "'"; j += 2; continue; } break; }
            v += s.charAt(j++);
          }
          out.push({ t: 'str', v: v }); i = j + 1; continue;
        }
        if (c === '`') { var e = s.indexOf('`', i + 1); out.push({ t: 'id', v: s.substring(i + 1, e).toUpperCase() }); i = e + 1; continue; }
        if ((m = /^(<=|>=|<>|!=|[(),=<>*+])/.exec(s.substring(i)))) { out.push({ t: 'op', v: m[1] }); i += m[1].length; continue; }
        if ((m = /^-?[0-9]+/.exec(s.substring(i)))) { out.push({ t: 'num', v: Number(m[0]) }); i += m[0].length; continue; }
        if ((m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(s.substring(i)))) { out.push({ t: 'word', v: m[0].toUpperCase() }); i += m[0].length; continue; }
        throw new Error('bad character ' + c);
      }
      return out;
    }

    function run(sql) {
      var T = lex(sql), p = 0;
      function peek(v) { var t = T[p]; return t && (v === undefined || t.v === v) ? t : null; }
      function take(v) { var t = T[p]; if (!t || (v !== undefined && t.v !== v)) throw new Error('expected ' + v + ' at ' + (t ? t.v : 'end')); p++; return t; }
      function name() { var t = take(); if (t.t !== 'id' && t.t !== 'word') throw new Error('expected a name'); return t.v; }
      function table(n) { var tb = tables[n]; if (!tb) throw new Error('Table "' + n + '" not found'); return tb; }
      function value() { var t = take(); if (t.t === 'str' || t.t === 'num') return t.v; if (t.t === 'word' && t.v === 'NULL') return null; throw new Error('expected a value'); }
      function list(fn) { var a = []; take('('); for (;;) { a.push(fn()); if (peek(',')) { take(','); continue; } take(')'); return a; } }
      function cond() {
        function term() {
          if (peek('(')) { take('('); var e = orx(); take(')'); return e; }
          var col = name(), op = take().v, val = value();
          return function (row) {
            var a = row[col], b = val;
            if (typeof b === 'number') a = Number(a);
            switch (op) { case '=': return a === b; case '<>': case '!=': return a !== b; case '<': return a < b; case '>': return a > b; case '<=': return a <= b; case '>=': return a >= b; }
            throw new Error('bad operator ' + op);
          };
        }
        function andx() { var f = term(); while (peek('AND')) { take('AND'); var a = f, b = term(); f = (function (a, b) { return function (r) { return a(r) && b(r); }; })(a, b); } return f; }
        function orx() { var f = andx(); while (peek('OR')) { take('OR'); var a = f, b = andx(); f = (function (a, b) { return function (r) { return a(r) || b(r); }; })(a, b); } return f; }
        return orx();
      }
      function where() { if (peek('WHERE')) { take('WHERE'); return cond(); } return function () { return true; }; }
      function keyOf(tb, row) { return tb.pk.map(function (k) { return String(row[k]); }).join('\u0000'); }
      function store(tb, cols, vals) {
        var row = {};
        tb.cols.forEach(function (c) { row[c.n] = null; });
        cols.forEach(function (c, i) {
          var def = tb.cols.filter(function (x) { return x.n === c; })[0];
          if (!def) throw new Error('Column "' + c + '" not found');
          row[c] = vals[i] === null ? null : (def.num ? Number(vals[i]) : String(vals[i]));
        });
        tb.cols.forEach(function (c) { if (c.notnull && row[c.n] === null) throw new Error('NULL not allowed for column "' + c.n + '"'); });
        return row;
      }

      var verb = take().v, tb, cols, vals, w, n = 0;
      if (verb === 'CREATE') {
        take('TABLE'); take('IF'); take('NOT'); take('EXISTS');
        var tn = name(), defs = [], pk = [];
        take('(');
        for (;;) {
          if (peek('PRIMARY')) { take('PRIMARY'); take('KEY'); pk = list(name); }
          else {
            var cn = name(), type = take().v, d = { n: cn, num: /INT/.test(type), notnull: false };
            if (peek('(')) list(value);
            while (peek('NOT') || peek('PRIMARY')) {
              if (peek('NOT')) { take('NOT'); take('NULL'); d.notnull = true; }
              else { take('PRIMARY'); take('KEY'); pk = [cn]; }
            }
            defs.push(d);
          }
          if (peek(',')) { take(','); continue; }
          take(')'); break;
        }
        if (!tables[tn]) tables[tn] = { cols: defs, pk: pk, rows: [] };
        return { status: true, results: false };
      }
      if (verb === 'INSERT' || verb === 'MERGE') {
        take('INTO'); tb = table(name()); cols = list(name);
        if (verb === 'MERGE') { take('KEY'); list(name); }
        take('VALUES'); vals = list(value);
        var row = store(tb, cols, vals), k = keyOf(tb, row), at = -1;
        tb.rows.forEach(function (r, i) { if (keyOf(tb, r) === k) at = i; });
        if (at >= 0 && verb === 'INSERT') throw new Error('Unique index or primary key violation');
        if (at >= 0) tb.rows[at] = row; else tb.rows.push(row);
        return { status: true, results: false };
      }
      if (verb === 'UPDATE') {
        tb = table(name()); take('SET');
        var sets = [];
        for (;;) {
          var c = name(); take('=');
          if (peek() && peek().t === 'id') { var src = name(); take('+'); var add = value(); sets.push([c, { add: add, src: src }]); }   // `n`=`n`+1
          else sets.push([c, value()]);
          if (peek(',')) { take(','); continue; } break;
        }
        w = where();
        tb.rows.forEach(function (r) {
          if (!w(r)) return;
          sets.forEach(function (s) {
            var def = tb.cols.filter(function (x) { return x.n === s[0]; })[0]; if (!def) throw new Error('Column "' + s[0] + '" not found');
            var v = s[1] && typeof s[1] === 'object' ? Number(r[s[1].src]) + Number(s[1].add) : s[1];
            r[s[0]] = v === null ? null : (def.num ? Number(v) : String(v));
          });
          n++;
        });
        return { status: true, results: false };
      }
      if (verb === 'DELETE') {
        take('FROM'); tb = table(name()); w = where();
        tb.rows = tb.rows.filter(function (r) { return !w(r); });
        return { status: true, results: false };
      }
      if (verb === 'SELECT') {
        var want = [];
        if (peek('*')) { take('*'); want = null; } else { for (;;) { want.push(name()); if (peek(',')) { take(','); continue; } break; } }
        take('FROM'); tb = table(name()); w = where();
        var rows = tb.rows.filter(w).map(function (r) {
          var o = {};
          (want || tb.cols.map(function (c) { return c.n; })).forEach(function (c) { if (r[c] !== null && r[c] !== undefined) o[c] = String(r[c]); });
          return o;
        });
        return { status: true, results: true, count: rows.length, rows: rows };
      }
      throw new Error('unsupported statement ' + verb);
    }

    var faults = [];
    return {
      /** failNext(regexp): the next statement matching it fails as H2 would on a full or broken database. */
      failNext: function (re) { faults.push(re); },
      sql: function (s) {
        log.push(s);
        for (var f = 0; f < faults.length; f++) if (faults[f].test(s)) { faults.splice(f, 1); return { status: false, error: 'org.h2.jdbc.JdbcSQLException: General error' }; }
        try { var r = run(s); return r; } catch (e) { return { status: false, error: 'org.h2.jdbc.JdbcSQLException: ' + e.message }; }
      },
      tables: tables,
      log: log
    };
  }
  g.MiniSQL = { create: create };
})(typeof globalThis !== 'undefined' ? globalThis : this);
