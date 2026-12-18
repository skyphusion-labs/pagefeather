from flask import Flask, request

from gatetest import sink

app = Flask(__name__)


@app.route("/a")
def a():
    return str(sink.run(request.args.get("q")))
