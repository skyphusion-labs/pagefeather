from flask import Flask, request

app = Flask(__name__)


@app.route("/s")
def s():
    return str(eval(request.args.get("q")))
